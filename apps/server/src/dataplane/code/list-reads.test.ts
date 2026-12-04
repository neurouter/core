import { describe, expect, it } from 'vitest';
import { ListReads } from './run-script.js';

const page = (count: number, next: string | null) => ({ count, has_more: next !== null, next_cursor: next });

describe('P1-13: list reads left open in a script', () => {
  it('counts the items of each walk, not of every walk over the same function', () => {
    const r = new ListReads();
    // fn.pages(limit=3, max_items=9): three pages, the last one's cursor never followed
    r.seen('ns.list_issues', true, null, page(3, 'a1'));
    r.seen('ns.list_issues', true, 'a1', page(3, 'a2'));
    r.seen('ns.list_issues', true, 'a2', page(3, 'a3'));
    // a second walk by hand: four pages, also left open
    r.seen('ns.list_issues', true, null, page(3, 'b1'));
    r.seen('ns.list_issues', true, 'b1', page(3, 'b2'));
    r.seen('ns.list_issues', true, 'b2', page(3, 'b3'));
    r.seen('ns.list_issues', true, 'b3', page(3, 'b4'));
    // the note used to add both walks up ("stopped after 21 items")
    expect(r.notes()).toEqual(['ns.list_issues pages stopped after 12 items while more exist (max_items, or no .next()).']);
  });

  it('says nothing once every walk read to the end', () => {
    const r = new ListReads();
    r.seen('ns.list_issues', true, null, page(3, 'a1'));
    r.seen('ns.list_issues', true, 'a1', page(2, null));
    expect(r.notes()).toEqual([]);
  });
});
