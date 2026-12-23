export type Fields = Readonly<Record<string, unknown>>;

/**
 * What must not be missed of an offer that no row stands for: each only where it is so, so that what is
 * said of an ordinary one grows by nothing. Given its id and shop alone, a model could write "Buy
 * {listing:1}" of a refurbished one. It covers these and no more: a condition that is not new, one the
 * title states (a page that says new can be titled "refurbished"), a match that is not exact, a reason
 * it was set apart, a page that was gone. `judged`: what a search made of it, where that stands apart.
 */
export function unusual(offer: Fields, judged: Fields = offer): Fields {
  const { set_apart_because: apart, match, title_condition: inTitle } = judged;
  const condition = [offer.condition, judged.condition].find((c) => c != null && c !== 'new');
  return {
    ...(condition === undefined ? {} : { condition }),
    ...(inTitle == null ? {} : { title_condition: inTitle }),
    ...(match == null || match === 'exact' ? {} : { match }),
    ...(apart == null ? {} : { set_apart_because: apart }),
    ...(offer.page_gone === true ? { page_gone_then: true } : {}),
  };
}
