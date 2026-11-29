import { FirmaError, type FirmaSendRequest } from "./firma-client.js";
import { FirmaHttpClient } from "./firma-http-client.js";

const request: FirmaSendRequest = {
  name: "Vehicle Lease Agreement - Test LLC",
  pdf: Buffer.from("%PDF-1.4 test"),
  recipient: { firstName: "Test", lastName: "Driver", email: "d@test.test" },
  anchors: [
    {
      kind: "text",
      anchor: "{{LESSEE_NAME}}",
      value: "Test Driver",
      fontSize: 11,
      widthPct: 12.5,
      heightPct: 1.9,
      xOffsetPct: 0,
    },
    {
      kind: "signature",
      anchor: "{{LESSEE_SIGNATURE}}",
      widthPct: 20,
      heightPct: 3.6,
      xOffsetPct: 0,
      yOffsetPct: -2,
    },
    {
      kind: "date",
      anchor: "{{LESSEE_DATE}}",
      widthPct: 17,
      heightPct: 1.7,
      xOffsetPct: 0,
      fontSize: 11,
    },
  ],
};

/** The address a `fetch` call was given, whatever form it came in. */
function href(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

function respond(status: number, body: unknown): typeof fetch {
  return () =>
    Promise.resolve(
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
      }),
    );
}

describe("FirmaHttpClient", () => {
  it("refuses to be built without a key", () => {
    expect(() => new FirmaHttpClient({ apiKey: "" })).toThrow(/FIRMA_API_KEY/);
  });

  it("posts the PDF and the anchors with the key alone in Authorization, and returns firma's id", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: (url, init) => {
        seen = { url: url as string, init: init as RequestInit };
        return respond(201, { id: "req-1", status: "sent" })(url, init);
      },
    });

    await expect(client.createAndSend(request)).resolves.toEqual({
      signingRequestId: "req-1",
    });

    expect(seen?.url).toBe(
      "https://api.firma.dev/functions/v1/signing-request-api/signing-requests/create-and-send",
    );
    expect(seen?.init.method).toBe("POST");
    expect(seen?.init.headers).toMatchObject({ Authorization: "secret-key" });
    const body = JSON.parse(seen?.init.body as string) as Record<string, any>;
    expect(body.name).toBe("Vehicle Lease Agreement - Test LLC");
    expect(body.document).toBe(request.pdf.toString("base64"));
    expect(body.recipients).toEqual([
      {
        id: "temp_1",
        first_name: "Test",
        last_name: "Driver",
        email: "d@test.test",
        designation: "Signer",
      },
    ]);
    expect(body.anchor_tags).toHaveLength(3);
    expect(body.anchor_tags[0]).toMatchObject({
      anchor_string: "{{LESSEE_NAME}}",
      type: "text",
      recipient_id: "temp_1",
      read_only: true,
      read_only_value: "Test Driver",
      font_size: 11,
      width: 12.5,
      height: 1.9,
      ignore_if_not_present: false,
      remove_anchor_text: true,
      add_white_background: true,
    });
    expect(body.anchor_tags[1]).toMatchObject({
      type: "signature",
      y_offset: -2,
    });
    expect(body.anchor_tags[1]).not.toHaveProperty("read_only");
    expect(body.anchor_tags[2]).toMatchObject({
      type: "date",
      date_signing_default: true,
    });
  });

  it("turns firma's refusal into a FirmaError with firma's own words and without the key", async () => {
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: respond(400, {
        error: "anchor_tags[0]: recipient_id 'temp_1' not found in recipients",
        code: "VALIDATION_ERROR",
      }),
    });
    const error = await client.createAndSend(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirmaError);
    expect((error as FirmaError).status).toBe(400);
    expect((error as FirmaError).message).toContain("recipient_id 'temp_1'");
    expect((error as FirmaError).message).not.toContain("secret-key");
  });

  it("copes with an error body that is not JSON", async () => {
    const client = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: respond(502, "Bad gateway"),
    });
    await expect(client.createAndSend(request)).rejects.toThrow(
      "firma refused the request (502): Bad gateway",
    );
  });

  it("refuses an answer without an id", async () => {
    const client = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: respond(201, { status: "sent" }),
    });
    await expect(client.createAndSend(request)).rejects.toThrow(
      /no signing request id/,
    );
  });

  it("says firma may still have the request when it did not answer", async () => {
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: () => Promise.reject(new Error("socket hang up")),
    });
    const error = await client.createAndSend(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirmaError);
    expect((error as FirmaError).status).toBeNull();
    expect((error as FirmaError).message).toContain("socket hang up");
    expect((error as FirmaError).message).toContain("dashboard");
    expect((error as FirmaError).message).not.toContain("secret-key");
  });
});

const BASE =
  "https://api.firma.dev/functions/v1/signing-request-api/signing-requests";

/** firma's answer for one request, shaped as the real API gives it (checked in the D75 spike). */
function requestJson(over: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    status: {
      sent: true,
      finished: false,
      cancelled: false,
      declined: false,
      expired: false,
    },
    timestamps: {
      sent_on: "2026-10-21T12:00:00Z",
      finished_on: null,
      cancelled_on: null,
      declined_on: null,
      last_changed_on: "2026-10-21T12:00:00Z",
    },
    certificate: { generated: false },
    expires_at: null,
    final_document_download_url: null,
    certificate_only_download_url: null,
    ...over,
  };
}

describe("FirmaHttpClient.getSigningRequest", () => {
  it("reads one request with the key in Authorization, and asks the audit trail only while it is still sent", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: (url, init) => {
        seen.push({ url: url as string, init: init as RequestInit });
        return respond(
          200,
          href(url).endsWith("/audit")
            ? {
                results: [
                  {
                    source: "admin",
                    event: "activity",
                    timestamp: "2026-10-21T12:00:01Z",
                  },
                  {
                    source: "signer",
                    event: "document_viewed",
                    timestamp: "2026-10-21T12:05:00Z",
                  },
                  {
                    source: "signer",
                    event: "document_viewed",
                    timestamp: "2026-10-21T12:09:00Z",
                  },
                ],
              }
            : requestJson(),
        )(url, init);
      },
    });

    const state = await client.getSigningRequest("req-1");

    expect(seen.map((call) => call.url)).toEqual([
      `${BASE}/req-1`,
      `${BASE}/req-1/audit`,
    ]);
    expect(seen[0].init.headers).toMatchObject({ Authorization: "secret-key" });
    expect(state).toEqual({
      id: "req-1",
      status: "sent",
      viewedAt: new Date("2026-10-21T12:05:00Z"),
      endedAt: null,
      signedPdfUrl: null,
      certificateUrl: null,
    });
  });

  it("does not ask the audit trail for a request that is already finished", async () => {
    const urls: string[] = [];
    const client = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: (url, init) => {
        urls.push(href(url));
        return respond(
          200,
          requestJson({
            status: { sent: true, finished: true },
            timestamps: { finished_on: "2026-10-21T12:30:00Z" },
            certificate: { generated: true },
            final_document_download_url: "https://files.test/final.pdf?token=a",
            certificate_only_download_url:
              "https://files.test/cert.pdf?token=b",
          }),
        )(url, init);
      },
    });

    const state = await client.getSigningRequest("req-1");

    expect(urls).toEqual([`${BASE}/req-1`]);
    expect(state.status).toBe("finished");
    expect(state.endedAt).toEqual(new Date("2026-10-21T12:30:00Z"));
    expect(state.signedPdfUrl).toBe("https://files.test/final.pdf?token=a");
    expect(state.certificateUrl).toBe("https://files.test/cert.pdf?token=b");
  });

  it("turns firma's refusal into a FirmaError without the key", async () => {
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: respond(404, { error: "Signing request not found" }),
    });
    const error = await client
      .getSigningRequest("nope")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirmaError);
    expect((error as FirmaError).status).toBe(404);
    expect((error as FirmaError).message).toContain("not found");
    expect((error as FirmaError).message).not.toContain("secret-key");
  });

  it("says so when firma does not answer", async () => {
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: () => Promise.reject(new Error("timed out")),
    });
    const error = await client
      .getSigningRequest("req-1")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirmaError);
    expect((error as FirmaError).status).toBeNull();
    expect((error as FirmaError).message).toContain("timed out");
  });
});

describe("FirmaHttpClient.download", () => {
  const pdf = Buffer.from("%PDF-1.7 fake");

  it("fetches the link without sending the API key to it", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: (url, init) => {
        seen = { url: href(url), init: init as RequestInit };
        return Promise.resolve(
          new Response(pdf, { headers: { "content-type": "application/pdf" } }),
        );
      },
    });

    const file = await client.download("https://files.test/final.pdf?token=a");

    expect(seen?.url).toBe("https://files.test/final.pdf?token=a");
    expect(JSON.stringify(seen?.init.headers ?? {})).not.toContain(
      "secret-key",
    );
    expect(seen?.init.redirect).toBe("error");
    expect(file.body.equals(pdf)).toBe(true);
    expect(file.contentType).toBe("application/pdf");
  });

  it("refuses a link that is not https", async () => {
    const client = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: respond(200, "x"),
    });
    await expect(client.download("http://files.test/a.pdf")).rejects.toThrow(
      /non-https/,
    );
  });

  it("refuses a file that is too large, by its declared size", async () => {
    const client = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: () =>
        Promise.resolve(
          new Response(pdf, {
            headers: { "content-length": String(26 * 1024 * 1024) },
          }),
        ),
    });
    await expect(client.download("https://files.test/a.pdf")).rejects.toThrow(
      /too large/,
    );
  });

  it("refuses a file that grows past the limit whatever the headers said", async () => {
    const big = new Uint8Array(26 * 1024 * 1024);
    const client = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: () => Promise.resolve(new Response(big)),
    });
    await expect(client.download("https://files.test/a.pdf")).rejects.toThrow(
      /too large/,
    );
  });

  it("refuses an empty file and a link that answers an error", async () => {
    const empty = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: () => Promise.resolve(new Response(new Uint8Array(0))),
    });
    await expect(empty.download("https://files.test/a.pdf")).rejects.toThrow(
      /empty file/,
    );
    const gone = new FirmaHttpClient({
      apiKey: "k",
      fetchImpl: respond(403, "expired"),
    });
    const error = await gone
      .download("https://files.test/a.pdf")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirmaError);
    expect((error as FirmaError).status).toBe(403);
  });
});

describe("FirmaHttpClient.cancel (D120)", () => {
  it("posts the reason and asks firma to tell the signer, with the key alone in Authorization", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: (url, init) => {
        seen = { url: href(url), init: init as RequestInit };
        return respond(200, { id: "req 1", status: { cancelled: true } })(
          url,
          init,
        );
      },
    });

    await expect(client.cancel("req 1", "Voided by staff")).resolves.toBe(
      undefined,
    );

    expect(seen?.url).toBe(
      "https://api.firma.dev/functions/v1/signing-request-api/signing-requests/req%201/cancel",
    );
    expect(seen?.init.method).toBe("POST");
    expect(seen?.init.headers).toEqual({
      Authorization: "secret-key",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(seen?.init.body as string)).toEqual({
      reason: "Voided by staff",
      notify_signers: true,
    });
  });

  it("turns firma's refusal (an already finished request) into a FirmaError with its status and without the key", async () => {
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: respond(409, { error: "Signing request already completed" }),
    });
    const error = await client.cancel("req-1", "Voided by staff").then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(FirmaError);
    expect((error as FirmaError).status).toBe(409);
    expect((error as FirmaError).message).toContain(
      "Signing request already completed",
    );
    expect((error as FirmaError).message).not.toContain("secret-key");
  });

  it("says so when firma does not answer", async () => {
    const client = new FirmaHttpClient({
      apiKey: "secret-key",
      fetchImpl: () => Promise.reject(new Error("socket hang up")),
    });
    const error = await client.cancel("req-1", "Voided by staff").then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(FirmaError);
    expect((error as FirmaError).status).toBeNull();
  });
});
