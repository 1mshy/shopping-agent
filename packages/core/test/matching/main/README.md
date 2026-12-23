# main's matcher, frozen

`packages/core/src/matching` as it stood on main at `c059833` (`matcher-t12.4`), the files `decideMatch` needs, byte for byte. The tests of P2-M1 compare the matcher with it: a listing may be `exact` only where this copy says `exact` (S§5.4). Do not edit it.

To check it: `git diff --no-index` of each file against `git show c059833:packages/core/src/matching/<file>`.
