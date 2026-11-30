import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { stripe, stripeKeyKind } from "./stripe.ts";

// Payout accounts are per Stripe mode; only the ones matching the server key are usable
const LIVEMODE = stripeKeyKind.endsWith("_live");

type Allocation = { needId: string; amount: number; transferId?: string; accountId?: string };

// The needs a payment's money belongs to. Never throws: bad stored data yields [] and the
// payment is left alone (and logged) rather than crashing payouts for everyone.
export function allocationsOf(p: any): Allocation[] {
  try {
    if (p.type === "spread") {
      let raw = p.spread_allocations;
      if (typeof raw === "string") raw = JSON.parse(raw);
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((a: any) => a && typeof a.needId === "string" && Number.isFinite(Number(a.amount)))
        .map((a: any) => ({ ...a, amount: Number(a.amount) }));
    }
    return p.need_id ? [{ needId: p.need_id, amount: Number(p.amount) }] : [];
  } catch {
    console.error(`[payout] unreadable spread_allocations on payment ${p?.id}`);
    return [];
  }
}

// The Stripe account a user's donations go to, or null if they can't receive money yet
export async function payoutAccountFor(db: SupabaseClient, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const { data } = await db.from("connected_accounts").select("stripe_account_id, onboarding_complete")
    .eq("user_id", userId).eq("livemode", LIVEMODE).maybeSingle();
  return data?.stripe_account_id && data.onboarding_complete ? data.stripe_account_id : null;
}

// Transfers Stripe already holds for this payment, by need. This (not idempotency keys,
// which expire after 24h and also replay failures) is what stops a payment being sent twice
// if a previous run died after Stripe sent the money but before we recorded it.
async function existingTransfers(paymentId: string): Promise<Map<string, { id: string; destination: string }>> {
  const found = new Map<string, { id: string; destination: string }>();
  const list = await stripe("GET", "transfers", { transfer_group: `payment_${paymentId}`, limit: 100 });
  for (const t of list.data || []) {
    const needId = t.metadata?.need_id;
    // Reversed ones count too: money that was sent and then pulled back is never re-sent automatically
    if (needId && !found.has(needId)) found.set(needId, { id: t.id, destination: t.destination });
  }
  return found;
}

async function logPayoutError(db: SupabaseClient, message: string, metadata: Record<string, unknown>, userId: string | null = null) {
  await db.from("error_logs").insert({
    error_type: "payout", message: message.slice(0, 1000), user_id: userId,
    metadata: { severity: "error", source: "sendHeldFunds", ...metadata },
  });
}

// Moves a platform-held payment (spread donations, or needs whose owner hadn't finished
// payout setup) to each recipient's connected account. Donation money never waits on the
// platform for a goal: it leaves as soon as the recipient can receive it.
// Safe to call repeatedly and concurrently: the status claim lets one caller work on a
// payment at a time, and shares Stripe already sent are recognised and never re-sent.
export async function sendHeldFunds(db: SupabaseClient, paymentId: string, reason: string) {
  const result = { transferred: 0, failed: 0, totalDollars: 0 };
  const { data: claimed } = await db.from("payments").update({ status: "transferring" })
    .eq("id", paymentId).eq("status", "completed").eq("destination_charge", false).select("*");
  const p = claimed?.[0];
  if (!p) return result;

  const allocations = allocationsOf(p);
  const isSpread = p.type === "spread";
  let remaining = 0;
  let singleAccount: string | null = null;
  try {
    if (allocations.length === 0) {
      remaining = 1; // nothing we can route: leave it held for a person to look at
      await logPayoutError(db, "held payment has no need to send it to", { payment_id: p.id });
      return result;
    }
    const already = await existingTransfers(p.id);
    let chargeId: string | null | undefined;
    // Record progress after every transfer so a crash can't lose track of money sent
    const save = async () => {
      if (isSpread) await db.from("payments").update({ spread_allocations: allocations }).eq("id", p.id);
    };

    for (const a of allocations) {
      if (a.transferId) continue;
      const seen = already.get(a.needId);
      if (seen) {
        a.transferId = seen.id;
        a.accountId = seen.destination;
        singleAccount = seen.destination;
        await save();
        continue;
      }
      const cents = Math.round(a.amount * 100);
      if (cents < 1) continue;
      const { data: need } = await db.from("needs").select("user_id").eq("id", a.needId).maybeSingle();
      const accountId = await payoutAccountFor(db, need?.user_id);
      if (!accountId) { remaining++; continue; }
      try {
        if (chargeId === undefined) {
          const pi = p.stripe_payment_intent_id ? await stripe("GET", `payment_intents/${p.stripe_payment_intent_id}`) : null;
          chargeId = typeof pi?.latest_charge === "string" ? pi.latest_charge : pi?.latest_charge?.id || null;
        }
        // Key changes each hour so a failure (e.g. low balance) can be retried after it's fixed;
        // the transfer_group check above is what prevents a second send.
        const attempt = Math.floor(Date.now() / 3_600_000);
        const t = await stripe("POST", "transfers", {
          amount: cents,
          currency: "usd",
          destination: accountId,
          transfer_group: `payment_${p.id}`,
          ...(chargeId ? { source_transaction: chargeId } : {}),
          metadata: { payment_id: p.id, need_id: a.needId, user_id: need!.user_id, type: reason },
        }, `transfer-${p.id}-${a.needId}-${attempt}`);
        a.transferId = t.id;
        a.accountId = accountId;
        singleAccount = accountId;
        result.transferred++;
        result.totalDollars += a.amount;
        await save();
      } catch (err) {
        console.error(`[payout] transfer failed for ${p.id} / need ${a.needId}:`, (err as Error).message);
        await logPayoutError(db, `transfer failed: ${(err as Error).message}`, { payment_id: p.id, need_id: a.needId }, need?.user_id || null);
        remaining++;
        result.failed++;
      }
    }
  } catch (err) {
    // Anything unexpected (Stripe or database unreachable): keep the money held and retry later
    console.error(`[payout] sendHeldFunds aborted for ${p.id}:`, (err as Error).message);
    await logPayoutError(db, `payout aborted: ${(err as Error).message}`, { payment_id: p.id }).catch(() => {});
    remaining = Math.max(remaining, 1);
    result.failed++;
  } finally {
    // Always release the claim, or the payment would be stuck in "transferring" forever
    await db.from("payments").update({
      status: remaining === 0 ? "transferred" : "completed",
      ...(isSpread ? { spread_allocations: allocations } : {}),
      ...(!isSpread && singleAccount ? { connected_account_id: singleAccount } : {}),
    }).eq("id", p.id).eq("status", "transferring");
  }
  result.totalDollars = Math.round(result.totalDollars * 100) / 100;
  return result;
}

// Sends every held payment (single-need or spread share) belonging to these needs
export async function sendHeldFundsForNeeds(db: SupabaseClient, needIds: string[], reason: string) {
  const total = { transferred: 0, failed: 0, totalDollars: 0 };
  if (needIds.length === 0) return total;
  const wanted = new Set(needIds);
  const ids = new Set<string>();
  // Chunked so a user with many needs can't overflow the request URL
  for (let i = 0; i < needIds.length; i += 100) {
    const { data } = await db.from("payments").select("id").in("need_id", needIds.slice(i, i + 100))
      .eq("status", "completed").eq("destination_charge", false);
    for (const p of data || []) ids.add(p.id);
  }
  const { data: spread } = await db.from("payments").select("id, type, spread_allocations")
    .eq("type", "spread").eq("status", "completed").eq("destination_charge", false);
  for (const p of spread || []) {
    if (allocationsOf(p).some((a) => wanted.has(a.needId) && !a.transferId)) ids.add(p.id);
  }
  for (const id of ids) {
    const r = await sendHeldFunds(db, id, reason).catch((err) => {
      console.error(`[payout] ${id}:`, (err as Error).message);
      return { transferred: 0, failed: 1, totalDollars: 0 };
    });
    total.transferred += r.transferred;
    total.failed += r.failed;
    total.totalDollars += r.totalDollars;
  }
  total.totalDollars = Math.round(total.totalDollars * 100) / 100;
  return total;
}

// Pulls back money already sent from a platform-held payment before it is refunded, so the
// platform isn't left paying the donor back while the recipient keeps the donation.
export async function reverseHeldTransfers(db: SupabaseClient, p: any) {
  if (p.destination_charge) return; // Stripe reverses these itself (reverse_transfer)
  const sent = await existingTransfers(p.id);
  for (const a of allocationsOf(p)) if (a.transferId && !sent.has(a.needId)) sent.set(a.needId, { id: a.transferId, destination: a.accountId || "" });
  for (const [needId, t] of sent) {
    const tr = await stripe("GET", `transfers/${t.id}`);
    const left = tr.amount - (tr.amount_reversed || 0);
    if (left > 0) await stripe("POST", `transfers/${t.id}/reversals`, { amount: left, metadata: { payment_id: p.id, need_id: needId } }, `reverse-${t.id}`);
  }
}

// Side effects for a freshly completed payment: send held donations on to recipients,
// then in-app notifications
export async function onPaymentCompleted(db: SupabaseClient, paymentId: string) {
  const { data: p } = await db.from("payments").select("*").eq("id", paymentId).maybeSingle();
  if (!p) return;
  if (!p.destination_charge) {
    // A failed transfer leaves the payment "completed"; onboarding and auto-payouts retry it
    await sendHeldFunds(db, p.id, "on_payment").catch((err) =>
      console.error(`[payout] sendHeldFunds failed for ${p.id}:`, (err as Error).message));
  }
  const allocations = allocationsOf(p);
  const who = p.is_anonymous ? "A kind stranger" : (p.contributor_name || "Someone");

  for (const a of allocations) {
    const { data: need } = await db.from("needs").select("user_id, title, status, goal_amount").eq("id", a.needId).maybeSingle();
    if (!need) continue;
    await db.from("notifications").insert({
      user_id: need.user_id, type: "contribution", title: "New Spot!",
      message: `${who} spotted $${Number(a.amount).toFixed(2)} on "${need.title}"`,
      need_id: a.needId, avatar: p.is_anonymous ? "" : (p.contributor_avatar || ""),
    });
    if (need.status === "Goal Met") {
      await db.from("notifications").insert({
        user_id: need.user_id, type: "goal_met", title: "Goal Met!",
        message: `Congratulations! "${need.title}" reached its $${Number(need.goal_amount)} goal!`,
        need_id: a.needId,
      });
    }
    await db.from("activity_feed").insert({
      type: "contribution", user_id: p.is_anonymous ? null : p.contributor_id, user_name: who,
      user_avatar: p.is_anonymous ? "" : (p.contributor_avatar || ""), need_id: a.needId,
      need_title: need.title, amount: a.amount, message: `spotted $${Number(a.amount).toFixed(2)} on "${need.title}"`,
    });
  }
}
