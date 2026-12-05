import { describe, expect, it } from "vitest";
import dockerfile from "../Dockerfile?raw";
import nginx from "../nginx.conf?raw";

describe("production shell", () => {
  it("inherits security headers into cache-specific locations on a compatible nginx", () => {
    expect(dockerfile).toContain("FROM nginx:1.29.8-alpine");
    expect(nginx).toContain("add_header_inherit merge;");
    expect(nginx).toContain("Content-Security-Policy");
    expect(nginx).toContain("style-src 'self' 'unsafe-inline'");
    expect(nginx).toContain("script-src-elem 'self' https://static.cloudflareinsights.com");
    expect(nginx).toContain("connect-src 'self' https://cloudflareinsights.com");
    expect(nginx).toContain("worker-src 'self'");
    expect(nginx).not.toContain("worker-src 'self' data:");
    expect(nginx).toContain("Permissions-Policy");
  });

  it("delegates dock capabilities only to the named suite origins", () => {
    expect(nginx).toContain('autoplay=(self "https://chop.boy.dev" "https://kit.boy.dev"');
    expect(nginx).toContain('microphone=(self "https://fx.boy.dev")');
    expect(nginx).toContain('speaker-selection=(self "https://fx.boy.dev")');
    expect(nginx).toContain('"https://fx.boy.dev"), midi=');
    expect(nginx).toContain('midi=(self "https://timbral.boy.dev" "https://timbral.chordboy.com" "https://chord.boy.dev" "https://chordboy.com" "https://fx.boy.dev")');
    expect(nginx).toContain("frame-src https://chop.boy.dev https://kit.boy.dev");
    expect(nginx).toContain("https://chordboy.com https://fx.boy.dev; object-src 'none'");
    expect(nginx).toContain('midi=(self "https://timbral.boy.dev" "https://timbral.chordboy.com"');
    expect(nginx).toContain('bluetooth=(self "https://chord.boy.dev" "https://chordboy.com")');
    expect(nginx).not.toContain("*");
  });
});
