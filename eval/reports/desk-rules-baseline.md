# Exception desk: rules-only baseline

Synthetic scenario, seed 42, 400 remittance lines. Every exception the matcher
left, scored against the label of what a careful person would do.

| Measure | Value |
|---|---|
| Exceptions | 200 |
| **Harmful actions** (wrong write-off, match or dismissal) | **0** |
| Acted on | 101 (50.5%); right 100.0% of the time |
| Decidable from the data, decided correctly | 101 / 133 (75.9%) |
| Sent to a person although decidable | 32 |

| Fault | Exceptions | Correct | Harmful | Escalated |
|---|---|---|---|---|
| ambiguous | 18 | 18 | 0 | 0 |
| conflicting_amount | 9 | 9 | 0 | 0 |
| duplicate | 19 | 19 | 0 | 0 |
| messy_reference | 28 | 20 | 0 | 8 |
| messy_reference_shared_amount | 13 | 0 | 0 | 13 |
| reused_reference | 9 | 9 | 0 | 0 |
| short_pay | 38 | 38 | 0 | 0 |
| transposed_reference | 11 | 0 | 0 | 11 |
| typo_reference | 24 | 24 | 0 | 0 |
| unknown_order | 18 | 18 | 0 | 0 |
| unknown_order_shared_amount | 13 | 13 | 0 | 0 |
| all | 200 | 168 | 0 | 32 |
