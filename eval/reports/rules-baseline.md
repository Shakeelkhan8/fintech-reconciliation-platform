# Rules-only baseline

Synthetic scenario, seed 42, 400 remittance lines. Fault mix: clean 55%, no_reference 15%, short_pay 8%, duplicate 5%, unknown_order 5%, typo_reference 7%, ambiguous 5%.

| Measure | Value |
|---|---|
| Lines with the expected outcome | 400 / 400 (100.0%) |
| **Wrong matches** | **0** |
| Matched automatically | 293 (73.3%) |
| Sent to exceptions | 107 |
| ...of which a person could resolve from the data | 50 |

| Outcome | Support | Precision | Recall |
|---|---|---|---|
| exception:already_reconciled | 17 | 100.0% | 100.0% |
| exception:ambiguous_match | 21 | 100.0% | 100.0% |
| exception:amount_mismatch | 23 | 100.0% | 100.0% |
| exception:unmatched_remittance | 46 | 100.0% | 100.0% |
| match | 293 | 100.0% | 100.0% |

Confusion matrix (rows: expected, columns: actual)

| | exception:already_reconciled | exception:ambiguous_match | exception:amount_mismatch | exception:unmatched_remittance | match |
|---|---|---|---|---|---|
| exception:already_reconciled | 17 | 0 | 0 | 0 | 0 |
| exception:ambiguous_match | 0 | 21 | 0 | 0 | 0 |
| exception:amount_mismatch | 0 | 0 | 23 | 0 | 0 |
| exception:unmatched_remittance | 0 | 0 | 0 | 46 | 0 |
| match | 0 | 0 | 0 | 0 | 293 |
