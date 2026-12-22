import { CamoufoxFetcher } from "@camoufox/camoufox";
import { downloadMmdb } from "@camoufox/camoufox/dist/geolocation.js";

const githubToken = process.env.GITHUB_TOKEN?.trim() || "";
const originalFetch = globalThis.fetch;

function getUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === "object" && "url" in input) {
    return String(input.url);
  }
  return "";
}

function shouldAttachGithubToken(url) {
  return (
    url.startsWith("https://api.github.com/") ||
    url.startsWith("https://github.com/") ||
    url.startsWith("https://objects.githubusercontent.com/")
  );
}

if (githubToken) {
  console.log("Using GITHUB_TOKEN for Camoufox GitHub downloads.");

  globalThis.fetch = async (input, init) => {
    const url = getUrl(input);
    if (!shouldAttachGithubToken(url)) {
      return originalFetch(input, init);
    }

    const headers = new Headers(
      init?.headers ??
        (input && typeof input === "object" && "headers" in input ? input.headers : undefined),
    );

    if (!headers.has("authorization")) {
      headers.set("authorization", `Bearer ${githubToken}`);
    }

    if (url.startsWith("https://api.github.com/")) {
      headers.set("accept", "application/vnd.github+json");
      headers.set("x-github-api-version", "2022-11-28");
    }

    return originalFetch(input, { ...init, headers });
  };
}

// GitHub drops release downloads now and then, which would fail the whole image build.
async function retry(label, download, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await download();
    } catch (error) {
      if (attempt >= attempts) throw error;
      console.warn(`${label} failed (attempt ${attempt}/${attempts}): ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 10_000));
    }
  }
}

await retry("Camoufox download", async () => (await new CamoufoxFetcher().init()).install());
await retry("GeoIP download", downloadMmdb);
