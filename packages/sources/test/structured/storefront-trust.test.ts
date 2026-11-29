import { expect, it } from 'vitest';
import { homeEvidence } from '../../src/directory/evidence.ts';
import { page } from './helpers.ts';

const home = 'https://shop.example/en-ca/';
const footer = `<footer><a href="/en-ca/pages/return-policy">Return &amp; Exchange</a>
  <p>Prepayment only.</p></footer>`;
const signals = (html: string, url = home) =>
  homeEvidence(page(`<html><body>${html}</body></html>`, url), new URL(url)).storefrontTrust;

it('reads the footer after a long visible menu of links and list items', () => {
  const menu = Array.from(
    { length: 300 },
    (_, i) => `<li><a href="/en-ca/collections/c${i}">Category ${i}</a></li>`,
  ).join('');
  expect(signals(`<nav><ul>${menu}</ul></nav>${footer}`)).toEqual({
    returnPolicy: true,
    imprint: false,
    postalAddress: false,
    prepaymentOnly: true,
  });
});

it('reads the footer of a home with many visible nodes before it', () => {
  const tiles = '<div>Tile</div>'.repeat(7000);
  expect(signals(`<main>${tiles}</main>${footer}`)).toMatchObject({
    returnPolicy: true,
    prepaymentOnly: true,
  });
});

it('does not read a popover, which is hidden until a script or button opens it', () => {
  expect(
    signals(
      '<div popover><a href="/en-ca/policies/refund-policy">Refund policy</a><p>Prepayment only</p></div>',
    ),
  ).toEqual({ returnPolicy: false, imprint: false, postalAddress: false, prepaymentOnly: false });
});

it('judges the same page again for each storefront it is asked about', () => {
  const html = page('<html><body><a href="/en-us/returns">Returns policy</a></body></html>', home);
  expect(homeEvidence(html, new URL(home)).storefrontTrust?.returnPolicy).toBe(false);
  const us = new URL('https://shop.example/en-us/');
  expect(homeEvidence(html, us).storefrontTrust?.returnPolicy).toBe(true);
  expect(homeEvidence(html, new URL(home)).storefrontTrust?.returnPolicy).toBe(false);
});
