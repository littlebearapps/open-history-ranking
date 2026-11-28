/**
 * #288 — parsed date tokens must not reach the FTS5 MATCH string.
 *
 * `parseQuery()` turns `1850s` into a yearFrom/yearTo BOOST (#258), but the raw
 * query went to `searchFTS`, where FTS5's implicit AND made `1850s` a required
 * token that almost no record carries → the lexical leg returned 0
 * (`gold rush Bendigo 1850s` → 0 vs `gold rush Bendigo` → 200 on the live DB).
 *
 * `lexicalQuery` is what the FTS leg receives: the query minus the NUMERIC date
 * token the parser consumed. Era words (`gold rush`, `federation`) are real
 * lexical content and stay — `cleanedQuery` strips them too, which is why it is
 * not the FTS input.
 */
import { describe, it, expect } from "vitest";
import { parseQuery, queryClass, coversTitle } from "./query-parse.js";

describe("parseQuery().lexicalQuery (#288)", () => {
  it.each([
    ["gold rush Bendigo 1850s", "gold rush Bendigo", 1850, 1859],
    ["Melbourne photograph the 1880s", "Melbourne photograph", 1880, 1889],
    ["shipwrecks 1850-1860 Port Phillip", "shipwrecks Port Phillip", 1850, 1860],
    ["convict records 19th century", "convict records", 1800, 1899],
    ["Eureka stockade in 1854", "Eureka stockade", 1854, 1854],
  ])("%s → FTS text %s (years %i–%i kept as a boost)", (q, lexical, from, to) => {
    const p = parseQuery(q);
    expect(p.lexicalQuery).toBe(lexical);
    expect(p.yearFrom).toBe(from);
    expect(p.yearTo).toBe(to);
  });

  it("keeps ERA keywords — they are lexical content, not a date token", () => {
    const p = parseQuery("gold rush Bendigo");
    expect(p.yearFrom).toBe(1851); // the era is still parsed as a boost …
    expect(p.lexicalQuery).toBe("gold rush Bendigo"); // … but stays in the MATCH
    expect(p.cleanedQuery).toBe("Bendigo"); // (why cleanedQuery is NOT the FTS input)
  });

  it("falls back to the original when the date token was the whole query", () => {
    expect(parseQuery("1850s").lexicalQuery).toBe("1850s");
  });

  it("leaves a query with no date token untouched", () => {
    expect(parseQuery("moorabbin oval st kilda").lexicalQuery).toBe("moorabbin oval st kilda");
  });
});

describe("'NN00s' is a century, not a decade (#288 secondary)", () => {
  it("1800s → 1800–1899", () => {
    const p = parseQuery("Aboriginal missions Victoria 1800s");
    expect([p.yearFrom, p.yearTo]).toEqual([1800, 1899]);
    expect(p.lexicalQuery).toBe("Aboriginal missions Victoria");
  });

  it("an ordinary decade is unchanged — 1880s → 1880–1889, 1910s → 1910–1919", () => {
    expect([parseQuery("1880s").yearFrom, parseQuery("1880s").yearTo]).toEqual([1880, 1889]);
    expect([parseQuery("1910s").yearFrom, parseQuery("1910s").yearTo]).toEqual([1910, 1919]);
  });
});

describe("event days + digit war names (#398 — VP Day ranked 2023 dancers #1–4)", () => {
  it.each([
    ["VP Day Sydney dancing celebrations", 1945, 1945],
    ["V-P Day crowds Martin Place", 1945, 1945],
    ["VE Day Melbourne", 1945, 1945],
    ["VJ-Day photographs", 1945, 1945],
    ["Armistice Day parade Ballarat", 1918, 1918],
    ["ww1 nurses", 1914, 1918],
    ["WW2 posters", 1939, 1945],
    ["ww 2 internment camps", 1939, 1945],
  ])("%s → years %i–%i (a boost; the words stay lexical)", (q, from, to) => {
    const p = parseQuery(q);
    expect([p.yearFrom, p.yearTo]).toEqual([from, to]);
    expect(p.lexicalQuery).toBe(q);
  });

  it("an explicit year beats an event day — commemorations recur yearly", () => {
    const p = parseQuery("Armistice Day ceremony 1930");
    expect([p.yearFrom, p.yearTo]).toEqual([1930, 1930]);
    expect(parseQuery("VP Day anniversary 1995").yearFrom).toBe(1995);
  });

  it("does not read look-alikes as an event day or a war", () => {
    expect(parseQuery("Vale Day family history").yearFrom).toBeUndefined();
    expect(parseQuery("wwii").yearFrom).toBe(1939);
    expect(parseQuery("www archive").yearFrom).toBeUndefined();
  });
});

describe("parseQuery().lexicalQuery keeps a date inside a quoted phrase (#292 item 3)", () => {
  it("a quoted date stays in the phrase (still parsed as a boost)", () => {
    const p = parseQuery('"bendigo 1860"');
    expect(p.lexicalQuery).toBe('"bendigo 1860"');
    expect(p.yearFrom).toBe(1860);
  });

  it("an unquoted date is stripped as before", () => {
    expect(parseQuery("bendigo 1860").lexicalQuery).toBe("bendigo");
    expect(parseQuery('"great western hotel" 1860').lexicalQuery).toBe('"great western hotel"');
  });

  it("uses the regex match position, not the first textual occurrence", () => {
    // `\b` keeps A1860 from matching, so the date the parser read is the QUOTED one
    expect(parseQuery('A1860 "Bendigo 1860"').lexicalQuery).toBe('A1860 "Bendigo 1860"');
  });

  it("curly quotes delimit the same way", () => {
    expect(parseQuery("“bendigo 1860”").lexicalQuery).toBe("“bendigo 1860”");
  });
});

describe("open-ended year ranges (#610)", () => {
  const cases: Array<[string, number | undefined, number | undefined, string]> = [
    ["photographs of ballarat gold miners before 1900", undefined, 1899, "photographs of ballarat gold miners"],
    ["pre-1900 maps of geelong", undefined, 1899, "maps of geelong"],
    ["pre 1900 maps", undefined, 1899, "maps"],
    ["letters prior to 1850", undefined, 1849, "letters"],
    ["melbourne trams after 1950", 1951, undefined, "melbourne trams"],
    ["post-1945 housing", 1946, undefined, "housing"],
    ["shipwrecks since 1880", 1880, undefined, "shipwrecks"],
    ["Until 1901 colonial gazette", undefined, 1901, "colonial gazette"],
  ];
  it.each(cases)("%s → yearFrom %s, yearTo %s, lexical %j", (q, from, to, lexical) => {
    const p = parseQuery(q);
    expect(p.yearFrom).toBe(from);
    expect(p.yearTo).toBe(to);
    expect(p.lexicalQuery).toBe(lexical);
  });

  it("an explicit closed range still wins — 'from 1850 to 1860' is a range, not open-ended", () => {
    const p = parseQuery("gold licences from 1850 to 1860");
    expect([p.yearFrom, p.yearTo]).toEqual([1850, 1860]);
  });

  it("post-war stays the era keyword, not an open range", () => {
    const p = parseQuery("post-war migration");
    expect([p.yearFrom, p.yearTo]).toEqual([1945, 1960]);
  });

  it("'from 1900' alone means OF 1900 — a single year, not open-ended", () => {
    const p = parseQuery("photos from 1900");
    expect([p.yearFrom, p.yearTo]).toEqual([1900, 1900]);
  });

  it.each([
    ["houses after 1880s", 1890, undefined, "houses"],
    ["pre-1900s photographs", undefined, 1899, "photographs"],
    ["before the 1880s goldfields", undefined, 1879, "goldfields"],
    ["since the 1850s mining", 1850, undefined, "mining"],
    ["until 1900s census", undefined, 1999, "census"],
    ["pre–1900 maps", undefined, 1899, "maps"],
    ["post—1945 housing", 1946, undefined, "housing"],
    ["shipping records till 1880", undefined, 1880, "shipping records"],
    ["after 1850 before 1900 diaries", 1851, 1899, "diaries"],
    ["up to 2500 records before 1900", undefined, 1899, "up to 2500 records"],
  ])("decades, dashes, 'till', two bounds, a skipped implausible number: %s", (q, from, to, lexical) => {
    const p = parseQuery(q);
    expect([p.yearFrom, p.yearTo]).toEqual([from, to]);
    expect(p.lexicalQuery).toBe(lexical);
  });

  it.each(["gold licences from 1850 until 1860", "1850 up to 1860", "1850 till 1860"])(
    "'until / up to / till' join a closed range: %s → 1850–1860",
    (q) => expect([parseQuery(q).yearFrom, parseQuery(q).yearTo]).toEqual([1850, 1860]),
  );

  it.each([
    ["Cairns Post 1910", "Cairns Post"],
    ["The Morning Post 1925", "The Morning Post"],
    ["Evening Post 1888 shipping", "Evening Post shipping"],
  ])("a masthead 'Post' + year stays a single year and keeps the title: %s", (q, lexical) => {
    const p = parseQuery(q);
    expect(p.yearFrom).toBe(p.yearTo);
    expect(p.lexicalQuery).toBe(lexical);
  });

  it("'before and after 1900' means around 1900 — a single year", () => {
    const p = parseQuery("melbourne before and after 1900");
    expect([p.yearFrom, p.yearTo]).toEqual([1900, 1900]);
  });

  it("a bare single year is unchanged", () => {
    const p = parseQuery("bushfire 1939");
    expect([p.yearFrom, p.yearTo]).toEqual([1939, 1939]);
  });

  it("a modifier before an out-of-range number is not a date", () => {
    const p = parseQuery("before 1200 items");
    expect([p.yearFrom, p.yearTo]).toEqual([undefined, undefined]);
  });
});

describe("queryClass — search-eval 2b-1 (#989, D18)", () => {
  it("one class per shape: an id, a whole-query quote, an NMA registration, a plain description", () => {
    expect(queryClass("VPRS 1189")).toBe("id");
    expect(queryClass('"wool store"')).toBe("quoted");
    expect(queryClass("R12345")).toBe("id");
    expect(queryClass("gold rush ballarat")).toBe("descriptive");
  });

  it("an id anywhere (series / catalogue ref) beats a quote; a partial quote inside a longer query is `quoted`", () => {
    expect(queryClass('photos of VPRS 515 "Pentridge"')).toBe("id");
    expect(queryClass("Flinders Street VHR H0951")).toBe("id");
    expect(queryClass('geelong "wool store" fire 1890')).toBe("quoted");
    expect(queryClass('an "unbalanced quote')).toBe("descriptive");
    expect(parseQuery('geelong "wool store"').queryClass).toBe("quoted");
  });

  it("known-item cover: the FTS top-1 title holds every query word of > 2 chars; one missing word does not", () => {
    expect(coversTitle("Flinders Street Station", "Flinders Street Station, Melbourne, 1927")).toBe(true);
    expect(coversTitle("Flinders Street Railway Station", "Flinders Street Station, Melbourne, 1927")).toBe(false);
    expect(coversTitle("of a to", "Of a to")).toBe(false); // no word of > 2 chars → never known-item
  });
});

/**
 * prov-unit-seek P1 (#1360, D5) — `VPRS <n>[/P<c>][,] unit <u>` and `VPRS <n>/P<c>/<u>` name a unit, in the stored
 * zero-stripped form (`12`, or `12.P0` with a consignment). `VPRS <n>/P<c>, <x>` is PROV's post-2021 record-ID citation,
 * not a unit, so it never sets one.
 */
describe("parseQuery().provUnit (prov-unit-seek D5)", () => {
  it("reads the unit forms, zeros stripped, without a year filter", () => {
    const cases: Array<[string, string]> = [
      ["VPRS 937 unit 12", "12"],
      ["vprs 937, unit 12", "12"],
      ["VPRS 937/P0 unit 12", "12.P0"],
      ["VPRS 937/P0000/12", "12.P0"],
      ["VPRS 0937 unit 012", "12"],
      ["VPRS 14517/P0001/13/168", "13.P1"],
    ];
    for (const [q, unit] of cases) {
      const p = parseQuery(q);
      expect(p.provUnit, q).toBe(unit);
      expect(p.provSeries, q).toBe(q.includes("14517") ? "VPRS14517" : "VPRS937");
      expect([p.yearFrom, p.yearTo], q).toEqual([undefined, undefined]);
    }
  });

  it("is absent for the record-ID citation, a bare series, a bare unit, and a unit of another series", () => {
    for (const q of ["VPRS 937/P0, 12", "VPRS 937", "unit 12", "VPRS 24 records, VPRS 937 unit 12"]) {
      expect(parseQuery(q).provUnit, q).toBeUndefined();
    }
  });
});
