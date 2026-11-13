# Rules-only baseline

Synthetic scenario, seed 42, 400 remittance lines. Fault mix: clean 32%, no_reference 13%, short_pay 8%, duplicate 5%, unknown_order 5%, typo_reference 7%, ambiguous 5%, combined_parcel 4%, messy_reference 6%, transposed_reference 3%, conflicting_amount 3%, reused_reference 3%, messy_reference_shared_amount 3%, unknown_order_shared_amount 3%.

| Measure | Value |
|---|---|
| Lines with the expected outcome | 400 / 400 (100.0%) |
| **Wrong matches** | **0** |
| Matched automatically | 200 (50.0%) |
| Sent to exceptions | 200 |
| ...of which a person could resolve from the data | 133 |

| Outcome | Support | Precision | Recall |
|---|---|---|---|
| exception:already_reconciled | 28 | 100.0% | 100.0% |
| exception:ambiguous_match | 18 | 100.0% | 100.0% |
| exception:amount_mismatch | 58 | 100.0% | 100.0% |
| exception:unmatched_remittance | 96 | 100.0% | 100.0% |
| match | 200 | 100.0% | 100.0% |

Confusion matrix (rows: expected, columns: actual)

| | exception:already_reconciled | exception:ambiguous_match | exception:amount_mismatch | exception:unmatched_remittance | match |
|---|---|---|---|---|---|
| exception:already_reconciled | 28 | 0 | 0 | 0 | 0 |
| exception:ambiguous_match | 0 | 18 | 0 | 0 | 0 |
| exception:amount_mismatch | 0 | 0 | 58 | 0 | 0 |
| exception:unmatched_remittance | 0 | 0 | 0 | 96 | 0 |
| match | 0 | 0 | 0 | 0 | 200 |
