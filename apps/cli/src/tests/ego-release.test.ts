import { expect, test } from "vitest";
import { changelog, releaseCheck } from "../commands/ego-release.js";

function section(version: string, label = "") {
  return '<section id="version-' + version.replaceAll(".", "-") + '"><header><h2 class="heading">' +
    '<span data-brand="ego-lite">ego<span>(lite)</span></span> ' + version + label + "</h2></header></section>";
}
function mac(body: string) {
  return '<div data-changelog-list="mac"><div data-article-body="mac">' + body +
    '</div></div><div data-changelog-list="windows">' + section("9.0.0.0") + "</div>";
}
const fixture = (html: string) => async (url: RequestInfo | URL) => {
  expect(url).toBe(changelog);
  return new Response(html, { headers: { "content-type": "text/html" } });
};

test.each([["0.6.5.9", "update-available"], ["0.6.5.36", "current"], ["0.6.5.39", "local-newer"]])(
  "compares four numeric parts for %s and excludes staged, beta and Windows", async (local, status) => {
    const page = mac(section("0.6.5.39", "<span>(Staged rollout)</span>") +
      section("0.6.5.36") + section("0.6.5.40", "(Beta)") + section("0.6.5.9"));
    expect(await releaseCheck(local, fixture(page))).toMatchObject({ latest: "0.6.5.36", status });
  });

test("reports unverified when offline, missing macOS, ambiguous, staged only or malformed", async () => {
  for (const response of [async () => { throw new Error("offline"); }, async () => new Response("", { status: 503 }),
    fixture(section("2.2.2.2")), fixture(mac(section("2.2.2.2", "(Staged rollout)"))),
    fixture(mac(section("2.2.2.2", "(unrecognized)") + section("1.1.1.1"))), fixture(mac("layout changed"))]) {
    expect(await releaseCheck("0.1.2.3", response)).toMatchObject({ status: "unverified", latest: null });
  }
  expect(await releaseCheck(null, fixture(mac(section("2.2.2.2"))))).toMatchObject({ status: "unverified" });
});
