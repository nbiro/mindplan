# MindPlan entity examples

Short, behavior-only examples. The rules are in `SKILL.md` of this skill.

## Refuse an Interaction with no Capability

**Ask:** "Add split & pay to checkout."

`orient_for_work()` lists no Capability about ordering. Do not create the Interaction. Answer:

> This needs a Capability first: every Interaction belongs to one. Is it part of an existing Capability, or something new (for example "Table ordering")?

## Reuse: the same behavior on a new Interface

**Ask:** "Let managers split the check from the back-office app too."

`orient_for_work({ query: "split check" })` finds `i-checkout-split`. No second Interaction: create the Interface and expose the existing one.

```
create_node({
  id: "if-back-office", type: "Interface", title: "Back office",
  description: "The managers' web app for running the restaurant.",
  edges: [{ edge_type: "exposes", target_id: "i-checkout-split" },
          { edge_type: "depends_on", target_id: "f-nextjs" }]
})
```

`i-checkout-split` is shipped, but the edge is on the new Interface, so nothing reopens.

## A new feature, greenfield

**Ask:** "Diners split the bill and pay their own share from their phone."

```
create_node({ id: "c-ordering", type: "Capability", title: "Table ordering",
  description: "Diners order and pay from their phone at the table." })
create_node({ id: "f-db-core", type: "Foundation", role: "infra", title: "Database",
  description: "Stores orders, payments, and tables." })
create_node({ id: "f-stripe", type: "Foundation", role: "adapter", title: "Stripe payments",
  description: "Takes card payments through Stripe." })
create_node({ id: "i-checkout-split", type: "Interaction", title: "Split the check",
  description: "A diner splits the table's bill and pays their own share from their phone.",
  change: "split-pay",
  edges: [{ edge_type: "belongs_to", target_id: "c-ordering" },
          { edge_type: "depends_on", target_id: "f-db-core" },
          { edge_type: "depends_on", target_id: "f-stripe" }] })
```

Body of `i-checkout-split`:

```
## Purpose

Let each diner at a table pay their own share without waiting for staff.

## Actor & Trigger

A diner chooses to split the bill on the table's open order.

## Behavior

The diner picks an even split or a split by item. Each payer gets their own payment request. A share can be paid once. The order closes when every share is paid.

## Acceptance Criteria

- Each payer sees and pays only their share.
- Paying a share twice is refused.
- The order closes when every share is paid.
```

## A Foundation's Contract

```
## Purpose

Card payments for every Interaction that charges a diner.

## Contract

Dependents ask for a payment of an amount for an order and get back a payment they can follow until it succeeds or fails. A payment is charged at most once, even when the request is retried. Failures say whether the diner can try again.

## Acceptance Criteria

- A retried request never charges twice.
- A declined card reports that the diner can try another card.
```

It names no SDK call, no file, and no setting: those live in the code and change without the contract changing.

## File a Bug

```
create_node({ id: "bug-double-charge", type: "Bug", title: "Double charge on split",
  description: "A diner who taps pay twice is charged twice for one share.",
  edges: [{ edge_type: "affects", target_id: "i-checkout-split" }] })
```

```
## Summary

Tapping pay twice on one share charges the diner twice.

## Repro Steps

1. Split a bill by item.
2. Tap pay on your share twice quickly.

## Expected / Actual

Expected one charge; actual two.

## Fix Checklist

- [ ] Root cause identified
- [ ] Fix implemented
- [ ] Regression test added
```

The fix lands in the files of `i-checkout-split`. While the Bug is open, `i-checkout-split` reads `unstable`.
