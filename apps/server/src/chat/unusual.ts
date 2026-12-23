export type Fields = Readonly<Record<string, unknown>>;

/**
 * What must not be missed of an offer that no row stands for: each only where it is so, so that what is
 * said of an ordinary one grows by nothing. Given its id and shop alone, a model could write "Buy
 * {listing:1}" of a refurbished one. `judged`: what the newest search made of it.
 */
export function unusual(offer: Fields, judged: Fields = offer): Fields {
  const { set_apart_because: apart, match } = judged;
  const condition = [offer.condition, judged.condition].find((c) => c != null && c !== 'new');
  return {
    ...(condition === undefined ? {} : { condition }),
    ...(match == null || match === 'exact' ? {} : { match }),
    ...(apart == null ? {} : { set_apart_because: apart }),
    ...(offer.page_gone === true ? { page_gone_then: true } : {}),
  };
}
