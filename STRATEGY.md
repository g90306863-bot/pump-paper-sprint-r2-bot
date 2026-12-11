# Paper trading strategy

`main.ts` imports the local `vendor/makefun-bot.ts` shim and calls its `runBot` loop. The shim owns the `hello`, `batch`, and `done` protocol; it applies fills, positions, marks, and events before each callback. The bot returns order dictionaries and the shim assigns client IDs and tracks pending orders. Buys and sells retain the harness slippage settings and pending, reserve-cap, cash, and transaction-fee checks.

The bot keeps a per-mint trade tape pruned to 31 slots. A momentum entry requires curve age of at least 800 slots; 5–60 SOL real reserves; at least 5 SOL net buying in the 30-slot window, six buys, and ten distinct buyers; buy volume at least three times sells; 8–60% price appreciation; and no buyer responsible for more than 35% of buy volume. It enters at most once per mint, with at least 200 slots between momentum entries.

Momentum positions start at 0.05 SOL. Adds are 0.15 SOL when current value is at least 110% of cost, price is at least 5% above the last buy price, and 30-slot net flow is at least 2 SOL. Position cost is capped at 0.80 SOL, with at most three open momentum positions and 2 SOL total position exposure. Every order is further limited by the live reserve cap and free cash after pending orders and transaction fees.

Positions are marked from virtual reserves after estimated 1.25% exit fees and a transaction fee. The bot exits below 85% of cost. There is no fixed take-profit: once value reaches 130% of cost, it exits if value falls below 70% of the peak. It also exits after 1,800 slots unless value is at least 120% of cost, or when 15-slot net flow is below -2 SOL while value is below cost. A protective sell waits for an existing sell order to clear.

A separate pacing probe targets 24 unique filled coins over 18,000 replay seconds, placing 0.011 SOL probes only on incomplete curves with at least 15 SOL real reserves. It keeps at most one probe active and sells it once its position is visible. Probe pacing retains the committed-position and order-count guardrails.

Iteration follows insertion order. The strategy uses no clock, randomness, environment values, or network access, preserving deterministic decisions.
