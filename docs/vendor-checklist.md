# Vendor checklist

What the vendor does before taking on a customer, and what is still open. It is written for the vendor, who is one person in Maine, USA, selling to US telecom and utility operators. It comes from legal research the owner had done. It is research, not legal advice, and nothing here is a legal conclusion.

Keep the filled-in records for each customer outside this repository. No customer name, contract or record belongs in the repo ([CLAUDE.md](../CLAUDE.md), rule 3).

## Before each customer: the sanctions check

1. Search the customer's full legal name on the US Treasury's sanctions list.
2. Write down the date, the exact name you searched, who searched and what came back.
3. Do it again before a renewal or a change of the customer's name or owner.

Why it is a step and not an option: every US person must comply with the Treasury's sanctions rules, and liability is strict, which means a person can be liable without meaning to break them. The Treasury does not prescribe one screening method, so the vendor picks a method, uses it every time and keeps the record. Sources: <https://ofac.treasury.gov/faqs/11> and <https://ofac.treasury.gov/faqs/65>.

This checklist suggests keeping four things:

| Customer legal name searched | Date | Searched by | Result |
|---|---|---|---|
| (the name as it appears on the signed agreement) | YYYY-MM-DD | (name) | (no match, or the match and what was done) |

If a search returns a possible match, stop and ask a lawyer before going on. How long to keep these records is also a question for the lawyer or accountant.

## Not done yet

These need a lawyer or an accountant. None of them is in the repository, and this page does not draft them. Until each is done, say so when anyone asks.

| Item | Who | Status |
|---|---|---|
| A signed customer agreement, signed by someone at the customer who has authority to bind it | Lawyer | Not done |
| A data processing agreement that names the sub-processors (see below) | Lawyer | Not done |
| License terms for a handed-over image (the Docker image, if a customer runs it themselves) | Lawyer | Not done |
| The assumed-name or company question: whether the vendor sells under a trade name or through a company, and what that needs | Lawyer or accountant | Not done |
| Maine sales tax: whether it applies to what is sold, and the registration if it does | Accountant | Not done |

What a lawyer will want to be handed, all of which exists already:

- What the product holds, for how long and how it is deleted: [data-handling.md](data-handling.md).
- The sub-processor the product can use today: only the AI provider the operator switches on, Anthropic or Amazon Bedrock Mantle. With `AI_PROVIDER=off` (the default) nothing is sent anywhere ([data-handling.md](data-handling.md#what-is-sent-to-the-ai-provider)). Where the customer runs the service, the host or cloud is the customer's own choice. If the vendor hosts it for a customer, that host would be a sub-processor too, and the full list is not written yet.
- What to do on a suspected exposure of data: [operations.md](operations.md#suspected-exposure-of-data).
- Security controls: [SECURITY.md](../SECURITY.md).
- Third-party license notices and the bill of materials: [docker.md](docker.md).
