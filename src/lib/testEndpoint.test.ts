import { describe, expect, it } from "vitest";
import { requireLocalTestEndpoint } from "./testEndpoint";

describe("isolated E2E endpoint", () => {
  it("accepts the disposable harness's numeric loopback URL", () => {
    expect(requireLocalTestEndpoint("http://127.0.0.1:54321")).toBe("http://127.0.0.1:54321");
    expect(requireLocalTestEndpoint("http://[::1]:54321/")).toBe("http://[::1]:54321");
  });
  it.each([undefined, "", "not-a-url", "https://example.com", "http://example.com:8090",
    "http://127.0.0.1.example.com:8090", "http://localhost:8090", "http://127.0.0.1",
    "http://127.0.0.1:8090/api", "http://user@127.0.0.1:8090", "http://127.0.0.1:8090/?redirect=foo"
  ])("rejects unsafe or malformed endpoint %s", (url) => {
    expect(() => requireLocalTestEndpoint(url)).toThrow("local HTTP PocketBase URL");
  });
});
