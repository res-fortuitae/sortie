import { describe, expect, test } from "bun:test";
import * as Result from "effect/Result";
import * as PktLine from "../src/PktLine.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);

describe("parseReceivePackRequest", () => {
  test("returns the commands and the first line's capabilities", () => {
    const body = encoder.encode(
      `${PktLine.pktLine(`${OLD} ${NEW} refs/heads/a\0report-status-v2 side-band-64k  quiet agent=git/2.54\n`)}${PktLine.pktLine(`${OLD} ${PktLine.ZERO_SHA} refs/heads/b\n`)}0000PACK`,
    );
    expect(Result.getOrThrow(PktLine.parseReceivePackRequest(body))).toEqual({
      updates: [
        { oldSha: OLD, newSha: NEW, ref: "refs/heads/a" },
        { oldSha: OLD, newSha: PktLine.ZERO_SHA, ref: "refs/heads/b" },
      ],
      capabilities: ["report-status-v2", "side-band-64k", "quiet", "agent=git/2.54"],
    });
  });

  test("skips shallow lines and rejects garbage", () => {
    const body = encoder.encode(
      `${PktLine.pktLine(`shallow ${OLD}\n`)}${PktLine.pktLine(`${OLD} ${NEW} refs/heads/a\0report-status\n`)}0000`,
    );
    expect(Result.getOrThrow(PktLine.parseReceivePackRequest(body)).capabilities).toEqual(["report-status"]);
    const refused = (text: string) => Result.getOrThrow(Result.flip(PktLine.parseReceivePackRequest(encoder.encode(text))));
    expect(refused("00zz")._tag).toBe("PktLineError");
    expect(refused(PktLine.pktLine("x y z\n")).message).toContain("missing flush");
  });
});

describe("report-status", () => {
  test("unpack ok, one ok/ng line per ref, flush; reasons are one line", () => {
    const report = PktLine.reportStatus([{ ref: "refs/heads/a" }, { ref: "refs/heads/b", rejection: "no\nway" }]);
    expect(decoder.decode(report)).toBe("000eunpack ok\n0014ok refs/heads/a\n001bng refs/heads/b no way\n0000");
  });

  test("requestedSideband prefers side-band-64k", () => {
    expect(PktLine.requestedSideband(["side-band", "side-band-64k"])).toBe("side-band-64k");
    expect(PktLine.requestedSideband(["side-band"])).toBe("side-band");
    expect(PktLine.requestedSideband(["report-status"])).toBeUndefined();
  });

  test("side-band packets are <len><channel><payload>, chunked by flavour", () => {
    expect(decoder.decode(PktLine.sidebandPackets(2, encoder.encode("hi\n"), "side-band-64k"))).toBe("0008\u0002hi\n");
    const big = new Uint8Array(2000).fill(97);
    const packets = PktLine.sidebandPackets(1, big, "side-band");
    // 995-byte payloads: 995 + 995 + 10, each with a 5-byte header.
    expect(packets.length).toBe(2000 + 3 * 5);
    expect(decoder.decode(packets.subarray(0, 5))).toBe("03e8\u0001");
    expect(PktLine.sidebandPackets(1, new Uint8Array(70000), "side-band-64k").length).toBe(70000 + 2 * 5);
  });

  test("receivePackResult: plain, side-banded, or undefined without report-status", () => {
    const refs = [{ ref: "refs/heads/main", rejection: "nope" }];
    const plain = PktLine.receivePackResult({ capabilities: ["report-status"], refs, message: "why" });
    expect(plain).toEqual(PktLine.reportStatus(refs));
    const banded = PktLine.receivePackResult({ capabilities: ["report-status-v2", "side-band-64k"], refs, message: "why" });
    const report = decoder.decode(PktLine.reportStatus(refs));
    expect(decoder.decode(banded!)).toBe(`${PktLine.pktLine("\u0002why\n")}${PktLine.pktLine(`\u0001${report}`)}0000`);
    expect(PktLine.receivePackResult({ capabilities: ["side-band-64k"], refs })).toBeUndefined();
  });
});
