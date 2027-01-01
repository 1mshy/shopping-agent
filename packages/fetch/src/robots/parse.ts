// The only module that imports robots-parser (S§3.3 "robots.txt: robots-parser"), so it can be
// swapped, and where its work is bounded: robots-parser is given only the groups that can apply to
// us, each of our names once a group, and a URL whose match would pass `MATCH_STEPS` gets no answer.
import robotsParser from 'robots-parser';

/** The rules of one robots.txt for one product token. */
export interface RobotsRules {
  /**
   * True or false for a URL of the robots.txt's own origin; undefined for any other URL, and for
   * one whose match would take more than `MATCH_STEPS`: nothing is then known, which is not
   * permission.
   */
  isAllowed(url: string): boolean | undefined;
}

/**
 * Characters of rules times characters of path one answer may compare, as `matchSteps` bounds
 * them. The real robots.txt files measured, up to 5,520 characters, need at most
 * 606,000 for a URL of 300 characters.
 */
export const MATCH_STEPS = 100_000_000;

/**
 * Parses `text` as the robots.txt of `robotsUrl` (the URL it was asked for: RFC 9309 §2.3.1.2
 * applies the rules to the initial authority, even after a redirect) for the product token
 * `token`.
 */
export function parseRobots(robotsUrl: string, text: string, token: string): RobotsRules {
  const own = ownGroups(text, token);
  const robots = robotsParser(robotsUrl, own.text);
  return {
    isAllowed: (url) =>
      matchSteps(own.rules, url) > MATCH_STEPS ? undefined : robots.isAllowed(url, token),
  };
}

interface Rule {
  /** Its length as robots-parser compares it, percent-encoded. */
  readonly length: number;
  /** Characters from its first `*` on; 0 with none. */
  readonly open: number;
}

/**
 * The robots.txt with only the lines of groups naming `*` or the token, and their rules. The lines
 * are read as robots-parser reads them: `key: value`, `#` begins a comment, consecutive user agents
 * share the rules that follow, and any other key ends their run.
 */
function ownGroups(
  text: string,
  token: string,
): { readonly text: string; readonly rules: readonly Rule[] } {
  const ours = new Set(['*', token.toLowerCase()]);
  const lines: string[] = [];
  const rules: Rule[] = [];
  let named = new Set<string>();
  let inAgents = false;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const content = line.split('#', 1)[0] ?? '';
    const colon = content.indexOf(':');
    const key = content.slice(0, Math.max(colon, 0)).trim().toLowerCase();
    if (key === '') continue;
    const value = content.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!inAgents) named = new Set();
      inAgents = true;
      const agent = (value.toLowerCase().split('/', 1)[0] ?? '').trim();
      if (!ours.has(agent) || named.has(agent)) continue;
      named.add(agent);
      lines.push(content);
      continue;
    }
    inAgents = false;
    if (named.size === 0) continue;
    lines.push(content);
    if (key === 'allow' || key === 'disallow') {
      const length = encodedLength(value);
      const star = value.indexOf('*');
      rules.push({ length, open: star === -1 ? 0 : length - star });
    }
  }
  return { text: lines.join('\n'), rules };
}

function encodedLength(pattern: string): number {
  try {
    return encodeURI(pattern).length;
  } catch {
    return pattern.length; // a lone surrogate: robots-parser compares it as written
  }
}

/**
 * An upper bound on what matching the rules against the URL's path costs. Up to its first `*` a
 * rule is compared once; from there on, each of its characters with every end of the path.
 */
function matchSteps(rules: readonly Rule[], url: string): number {
  const path = URL.parse(url)?.href.length ?? url.length;
  let steps = 0;
  for (const { length, open } of rules) steps += length + (path >> 3) + open * path;
  return steps;
}
