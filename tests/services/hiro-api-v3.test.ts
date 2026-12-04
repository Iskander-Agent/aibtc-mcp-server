/**
 * Hiro v1 -> v3 principal endpoint migration.
 *
 * Feeds responses recorded from the live v3 API (tests/fixtures/hiro-v3) through
 * HiroApiService and checks the v1-shaped values callers read: STX balance,
 * FT balances across two cursor pages, nonces, and account transactions.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/utils/storage.js", () => ({
  getHiroApiKey: vi.fn().mockResolvedValue(""),
  getStacksApiUrl: vi.fn().mockResolvedValue(""),
}));

import { HiroApiService } from "../../src/services/hiro-api.js";

const fx = JSON.parse(
  readFileSync(join(__dirname, "../fixtures/hiro-v3/principal-responses.json"), "utf8")
);
const ADDR: string = fx.address;
const PENDING: string = fx.pendingAddress;

type Route = (url: URL) => unknown | undefined;

function mockHiro(route: Route) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const body = route(url);
    if (body === undefined) {
      return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

/** Serves the recorded two-page FT list, keyed by the cursor query param. */
function ftRoute(url: URL) {
  if (url.pathname !== `/extended/v3/principals/${ADDR}/balances/ft`) return undefined;
  const cursor = url.searchParams.get("cursor");
  if (!cursor) return fx.ftPage1;
  if (cursor === fx.ftPage1.cursor.next) return fx.ftPage2;
  return undefined;
}

describe("HiroApiService v3 principal endpoints", () => {
  let hiro: HiroApiService;

  beforeEach(() => {
    hiro = new HiroApiService("mainnet");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("getStxBalance reads /v3/.../balances/stx and keeps the v1 fields", async () => {
    const calls = mockHiro((url) =>
      url.pathname === `/extended/v3/principals/${ADDR}/balances/stx` ? fx.stx : undefined
    );
    const bal = await hiro.getStxBalance(ADDR);
    expect(calls).toEqual([`/extended/v3/principals/${ADDR}/balances/stx`]);
    expect(bal).toEqual({
      balance: "49623477",
      locked: "0",
      lock_height: 0,
      lock_tx_id: "",
      burnchain_lock_height: 0,
      burnchain_unlock_height: 0,
    });
  });

  it("getStxBalance maps a locked object onto the flat v1 lock fields", async () => {
    mockHiro(() => fx.stxLocked);
    const bal = await hiro.getStxBalance(ADDR);
    // v1 `balance` was the total including locked STX; v3 `balance` keeps that meaning.
    expect(bal.balance).toBe("5000000000");
    expect(bal.locked).toBe("4000000000");
    expect(bal.lock_height).toBe(100);
    expect(bal.burnchain_lock_height).toBe(900000);
    expect(bal.burnchain_unlock_height).toBe(902100);
    expect(BigInt(bal.balance) - BigInt(bal.locked)).toBe(BigInt(fx.stxLocked.available));
  });

  it("getAccountBalances follows the FT cursor across both pages", async () => {
    const calls = mockHiro((url) =>
      url.pathname.endsWith("/balances/stx") ? fx.stx : ftRoute(url)
    );
    const balances = await hiro.getAccountBalances(ADDR);

    const ftCalls = calls.filter((c) => c.includes("/balances/ft"));
    expect(ftCalls).toHaveLength(2);
    expect(ftCalls[1]).toContain("cursor=");

    expect(balances.stx.balance).toBe("49623477");
    expect(Object.keys(balances.fungible_tokens)).toHaveLength(fx.ftPage1.total);
    expect(balances.fungible_tokens).toEqual({
      "SP3NE50GEXFG9SZGTT51P40X2CKYSZ5CC4ZTZ7A2G.welshcorgicoin-token::welshcorgicoin": { balance: "10254761984" },
      "SP1Y5YSTAHZ88XYK1VPDH24GY0HPX5J4JECTMY4A1.velar-token::velar": { balance: "3464288668" },
      "SP4SZE494VC2YC5JYG7AYFQ44F5Q4PYV7DVMDPBG.ststx-token::ststx": { balance: "4666268" },
      "SP3Y2ZSH8P7D50B0VBTSX11S7XSG24M1VB9YFQA4K.token-aeusdc::aeUSDC": { balance: "499278" },
      "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token::sbtc-token": { balance: "5178" },
    });
  });

  it("getTokenBalance finds a token on the second page and returns 0 for absent ones", async () => {
    mockHiro(ftRoute);
    // sBTC is the last entry on page 2 of the recorded list.
    await expect(
      hiro.getTokenBalance(ADDR, "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token")
    ).resolves.toBe("5178");
    await expect(
      hiro.getTokenBalance(ADDR, "SP4SZE494VC2YC5JYG7AYFQ44F5Q4PYV7DVMDPBG.ststx-token")
    ).resolves.toBe("4666268");
    await expect(
      hiro.getTokenBalance(ADDR, "SP000000000000000000002Q6VF78.not-held")
    ).resolves.toBe("0");
  });

  it("getUserTokens returns every holding across pages", async () => {
    mockHiro(ftRoute);
    const tokens = await hiro.getUserTokens(ADDR);
    expect(tokens.map((t) => t.balance)).toEqual([
      "10254761984",
      "3464288668",
      "4666268",
      "499278",
      "5178",
    ]);
  });

  it("getNonceInfo maps v3 nonces onto the v1 field names", async () => {
    mockHiro((url) =>
      url.pathname === `/extended/v3/principals/${ADDR}/nonces` ? fx.nonces : undefined
    );
    await expect(hiro.getNonceInfo(ADDR)).resolves.toEqual({
      possible_next_nonce: 764,
      last_executed_tx_nonce: 763,
      last_mempool_tx_nonce: null,
      detected_mempool_nonces: [],
      detected_missing_nonces: [],
    });
  });

  it("getNonceInfo keeps pending mempool nonces", async () => {
    mockHiro((url) =>
      url.pathname === `/extended/v3/principals/${PENDING}/nonces` ? fx.noncesPending : undefined
    );
    await expect(hiro.getNonceInfo(PENDING)).resolves.toEqual({
      possible_next_nonce: 4883,
      last_executed_tx_nonce: 4872,
      last_mempool_tx_nonce: 4882,
      detected_mempool_nonces: [4881, 4880, 4879, 4878, 4877, 4876, 4875, 4874, 4873],
      detected_missing_nonces: [],
    });
  });

  it("getAccountTransactions maps v3 rows and emulates offset with the cursor", async () => {
    const page1 = { ...fx.transactions, results: fx.transactions.results.slice(0, 1) };
    const page2 = {
      ...fx.transactions,
      cursor: { ...fx.transactions.cursor, next: null },
      results: fx.transactions.results.slice(1, 2),
    };
    const calls = mockHiro((url) => {
      if (url.pathname !== `/extended/v3/principals/${ADDR}/transactions`) return undefined;
      return url.searchParams.get("cursor") ? page2 : page1;
    });

    const res = await hiro.getAccountTransactions(ADDR, { limit: 1, offset: 1 });
    expect(calls).toHaveLength(2);
    expect(res.total).toBe(fx.transactions.total);
    expect(res.offset).toBe(1);
    expect(res.results).toHaveLength(1);

    const src = fx.transactions.results[1].transaction;
    const tx = res.results[0];
    expect(tx.tx_id).toBe(src.tx_id);
    expect(tx.tx_type).toBe(src.type);
    expect(tx.tx_status).toBe(src.status);
    expect(tx.sender_address).toBe(src.sender.address);
    expect(tx.nonce).toBe(src.sender.nonce);
    expect(tx.fee_rate).toBe(src.fee_rate);
    expect(tx.block_height).toBe(src.block.height);
    expect(tx.sponsored).toBe(src.sponsor !== null);
  });

  it("no request goes to a v1 address endpoint", async () => {
    const calls = mockHiro((url) => {
      if (url.pathname.endsWith("/balances/stx")) return fx.stx;
      if (url.pathname.endsWith("/nonces")) return fx.nonces;
      if (url.pathname.endsWith("/transactions")) return fx.transactions;
      if (url.pathname.endsWith("/transfers/stx/inbound")) return { total: 0, limit: 20, cursor: { next: null, previous: null, current: null }, results: [] };
      return ftRoute(url);
    });
    await hiro.getAccountBalances(ADDR);
    await hiro.getNonceInfo(ADDR);
    await hiro.getAccountTransactions(ADDR, { limit: 2 });
    await hiro.getStackerInfo(ADDR);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c).not.toContain("/extended/v1/address");
      expect(c.startsWith("/extended/v3/principals/")).toBe(true);
    }
  });
});
