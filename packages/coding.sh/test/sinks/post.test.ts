// redactUrl and redactUrlsIn (src/sinks/post.ts): what alert, sink and forwarder errors print
// in place of a URL. Every token here is made up; the Slack and Discord ones are built from
// parts so no line reads as a real webhook.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { postJson, redactUrl, redactUrlsIn } from "../../src/sinks/post.ts";

const TOKEN = "fake0token0for0tests0only0";
const slack = ["https://hooks.slack.com/services/", "T00FAKE/B00FAKE/", "not-a-real-token-just-a-test"].join("");
const discord = (host: string) => [`https://${host}/api/webhooks/`, "123456789/", "fake-discord-token-for-tests"].join("");

describe("redactUrl", () => {
  it("masks everything after /services/ in a Slack webhook", () => {
    assert.equal(redactUrl(slack), "https://hooks.slack.com/services/***");
  });

  it("masks the token in a Discord webhook on either host, and keeps the id and what follows", () => {
    assert.equal(redactUrl(discord("discord.com")), "https://discord.com/api/webhooks/123456789/***");
    assert.equal(redactUrl(discord("discordapp.com")), "https://discordapp.com/api/webhooks/123456789/***");
    assert.equal(redactUrl(`${discord("canary.discord.com")}/slack`), "https://canary.discord.com/api/webhooks/123456789/***/slack");
  });

  it("masks a path segment shaped like a key on any host, and only that segment", () => {
    assert.equal(redactUrl(`https://hooks.example.com/in/${TOKEN}/notify`), "https://hooks.example.com/in/***/notify");
    assert.equal(redactUrl("https://hooks.example.com/t/550e8400-e29b-41d4-a716-446655440000"), "https://hooks.example.com/t/***");
    // Too short, or letters only: a name, not a key.
    assert.equal(redactUrl("https://hooks.example.com/in/team0alerts0channel/notify"), "https://hooks.example.com/in/team0alerts0channel/notify");
    assert.equal(redactUrl("https://hooks.example.com/in/averyveryverylongpathsegment"), "https://hooks.example.com/in/averyveryverylongpathsegment");
  });

  it("drops the user name, password, query string and fragment", () => {
    assert.equal(redactUrl("https://user:pw-example@api.example.com/hooks/plain?token=abc#frag"), "https://api.example.com/hooks/plain");
  });

  it("keeps an OTLP collector's host, port and path", () => {
    assert.equal(redactUrl("https://collector.example.com:4318/v1/traces?x=1"), "https://collector.example.com:4318/v1/traces");
  });

  it("makes the same cuts on a string new URL refuses, and leaves a plain path as it is", () => {
    // Port out of range: new URL throws.
    const bad = redactUrl(`${slack.replace("slack.com", "slack.com:99999")}?x=1`);
    assert.equal(bad, "https://hooks.slack.com:99999/services/***");
    assert.equal(redactUrl(`http://user:pw-example@bad host/hook/${TOKEN}?k=v`), "http://bad host/hook/***");
    assert.equal(redactUrl(`no scheme/${TOKEN}`), "no scheme/***");
    assert.equal(redactUrl("/data/coding.sh/index.db"), "/data/coding.sh/index.db");
  });

  it("hides a store password with / ? or # in it, whether new URL refuses the URL or reads part of it as a port", () => {
    for (const pw of ["pa/ss-example", "12/ss-example", "pa?ss-example", "pa#ss-example"]) {
      const shown = redactUrl(`postgres://u:${pw}@db.example.com:5432/coding`);
      assert.equal(shown, "postgres://db.example.com:5432/coding", pw);
    }
  });
});

describe("redactUrlsIn", () => {
  it("masks a URL inside an error, as fetch puts one in when the URL has a password", () => {
    const message = `Request cannot be constructed from a URL that includes credentials: https://user:pw-example@hooks.example.com/in/${TOKEN}?q=1`;
    assert.equal(redactUrlsIn(message), "Request cannot be constructed from a URL that includes credentials: https://hooks.example.com/in/***");
  });

  it("masks the token of the URL it was given where a server echoes the path", () => {
    assert.equal(redactUrlsIn(`Cannot POST /in/${TOKEN}/notify`, `https://hooks.example.com/in/${TOKEN}/notify`), "Cannot POST /in/***/notify");
  });
});

describe("postJson errors", () => {
  it("hold no part of a path token, from a status or a thrown fetch", async () => {
    const url = `https://hooks.example.com/in/${TOKEN}`;
    const refused = (async () => new Response(`no route for ${url}`, { status: 404 })) as typeof fetch;
    const thrown = (async () => {
      throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${url}`);
    }) as typeof fetch;
    for (const fetch of [refused, thrown]) {
      const ack = await postJson(url, {}, { fetch });
      assert.equal(ack.ok, false);
      assert.ok(!ack.error!.includes(TOKEN), ack.error);
      assert.match(ack.error!, /hooks\.example\.com\/in\/\*\*\*/);
    }
  });
});
