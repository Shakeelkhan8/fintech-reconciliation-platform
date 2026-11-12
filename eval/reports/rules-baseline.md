# Rules-only baseline

Synthetic scenario, seed 42, 400 remittance lines. Fault mix: clean 51%, no_reference 15%, short_pay 8%, duplicate 5%, unknown_order 5%, typo_reference 7%, ambiguous 5%, combined_parcel 4%.

| Measure | Value |
|---|---|
| Lines with the expected outcome | 400 / 400 (100.0%) |
| **Wrong matches** | **0** |
| Matched automatically | 280 (70.0%) |
| Sent to exceptions | 120 |
| ...of which a person could resolve from the data | 68 |

| Outcome | Support | Precision | Recall |
|---|---|---|---|
| exception:already_reconciled | 22 | 100.0% | 100.0% |
| exception:ambiguous_match | 15 | 100.0% | 100.0% |
| exception:amount_mismatch | 33 | 100.0% | 100.0% |
| exception:unmatched_remittance | 50 | 100.0% | 100.0% |
| match | 280 | 100.0% | 100.0% |

Confusion matrix (rows: expected, columns: actual)

| | exception:already_reconciled | exception:ambiguous_match | exception:amount_mismatch | exception:unmatched_remittance | match |
|---|---|---|---|---|---|
| exception:already_reconciled | 22 | 0 | 0 | 0 | 0 |
| exception:ambiguous_match | 0 | 15 | 0 | 0 | 0 |
| exception:amount_mismatch | 0 | 0 | 33 | 0 | 0 |
| exception:unmatched_remittance | 0 | 0 | 0 | 50 | 0 |
| match | 0 | 0 | 0 | 0 | 280 |
