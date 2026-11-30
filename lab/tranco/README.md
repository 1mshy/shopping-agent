# Tranco list

Store trust shows a store's rank in the [Tranco](https://tranco-list.eu/) top 1M as a reason (S§5.5). Core never downloads the list. The operator downloads one and imports it offline. Never commit a list to this repository.

## Get a list

Open a list's page on tranco-list.eu, for example [PY22J](https://tranco-list.eu/list/PY22J), and note two things:

- the **list id** (`PY22J`);
- the **date it was generated**, under "Referencing the list" ("generated on 26 November 2026", so `2026-11-26`).

Download the page's "CSV of daily list (top 1M)" (`/download/PY22J/1000000`) or its ZIP. PY22J ranks pay-level domains, aggregated over 30 days of Crux, Farsight, Majestic, Radar and Umbrella. Its CSV is `rank,domain` with CRLF line ends and no header: 1,000,000 rows, 22.7 MB. The commands below call it `PY22J.csv`.

Tranco asks anyone using a list to cite its paper and name the specific list:

> Victor Le Pochat, Tom Van Goethem, Samaneh Tajalizadehkhoob, Maciej Korczyński, and Wouter Joosen. 2019. "Tranco: A Research-Oriented Top Sites Ranking Hardened Against Manipulation," Proceedings of the 26th Annual Network and Distributed System Security Symposium (NDSS 2019). https://doi.org/10.14722/ndss.2019.23386

## Import it

After Core has started once with this release (so its database has the Tranco tables), pipe the file into the running container:

```sh
docker compose exec -T core node dist/import-tranco.mjs PY22J 2026-11-26 - < PY22J.csv
```

Unzip a ZIP download first; the importer reads the CSV only.

Outside Docker, run `node apps/server/dist/import-tranco.mjs PY22J 2026-11-26 PY22J.csv` with `DATA_DIR` set as for the server.

The output gives the list id, its date, the row count and how many stores' reasons changed (here a directory holding the [Canadian seed pack](../country-packs/README.md), 588 of whose 22,028 hosts PY22J ranks):

```json
{"listId":"PY22J","listDate":"2026-11-26","rows":1000000,"storesUpdated":588}
```

What it does:

- It reads and checks the whole file first and refuses a malformed one whole: a rank out of sequence, a repeated domain, a name that is not a lower-case ASCII domain, a header, a blank line or more than 1,000,000 rows. A refused or interrupted import leaves the previous list and every reason as they were.
- Then one transaction replaces the list and brings the Tranco reason of every store that is not blocked in step with it. The running server keeps reading the previous list until then, and its writes wait only for that transaction (under half a second for PY22J on the machine that measured it).
- A ranked store's reason reads `bestbuy.ca is in the Tranco top 1M (rank 12289, list PY22J of 2026-11-26)`. The rank belongs to the store host's registrable domain. A storefront on a platform's shared domain (`*.myshopify.com`) gets none. The rank changes no trust tier.
- Importing a newer list replaces the old one and its reasons. Nothing expires a list: its date is in every reason.

PY22J adds 26.4 MB to the database and 23.0 MB to each backup copy (seven daily copies are kept).
