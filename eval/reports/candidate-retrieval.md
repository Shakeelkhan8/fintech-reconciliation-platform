# Candidate retrieval (trigram + exact amount)

Synthetic scenario, seed 42, 400 remittance lines. For each exception whose right
order is known from the labels, is that order among the candidates offered to the desk?

| Best action | Support | Recall@1 | Recall@5 |
|---|---|---|---|
| accept_short | 33 | 100.0% | 100.0% |
| flag_duplicate | 22 | 100.0% | 100.0% |
| manual_match | 35 | 100.0% | 100.0% |
| all | 90 | 100.0% | 100.0% |

Exceptions with no right order (best action needs_human): 30, of which
23 still get candidates. Those are distractors the desk must not pick.
