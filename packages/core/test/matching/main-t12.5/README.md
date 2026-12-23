# The matcher before the judge's confirmation, frozen

`packages/core/src/matching` as it stood on main at `71ce085` (`matcher-t12.5`), the files `decideMatch` needs, byte for byte. The tests of P2-J2 compare a search's verdicts with it: where the judge gives no answer, every listing stands as this copy has it, and no listing is `exact` by title rules unless this copy says so (S§5.4). Do not edit it. `../main/` is the older copy (`matcher-t12.4`) the tests of P2-M1 use.

To check it: `git diff --no-index` of each file against `git show 71ce085:packages/core/src/matching/<file>`.
