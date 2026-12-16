import type { Provider } from "../shared/types";

export function buildModelsUrl(apiBaseUrl: string, provider?: Provider): string {
  const url = new URL(apiBaseUrl.trim());
  url.pathname = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/(chat\/completions|responses|messages)$/, "");
  if (provider === "anthropic" && !url.pathname.endsWith("/v1")) {
    url.pathname = `${url.pathname}/v1`;
  }
  url.pathname = `${url.pathname}/models`;
  return url.toString();
}

export async function fetchProviderModels(
  apiBaseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
  provider?: Provider,
): Promise<string[]> {
  const trimmedKey = apiKey.trim();
  const headers: Record<string, string> = {};
  if (provider === "anthropic") {
    if (trimmedKey) headers["x-api-key"] = trimmedKey;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true";
  } else if (trimmedKey) {
    headers.Authorization = `Bearer ${trimmedKey}`;
  }
  const response = await fetch(buildModelsUrl(apiBaseUrl, provider), {
    headers,
    signal,
  });
  if (!response.ok) {
    throw new Error(`Model list request failed (HTTP ${response.status}).`);
  }

  const body: unknown = await response.json();
  const entries = Array.isArray(body)
    ? body
    : ((body as { data?: unknown; models?: unknown } | null)?.data ??
      (body as { models?: unknown } | null)?.models);
  if (!Array.isArray(entries)) {
    throw new Error("Provider returned an unrecognized model list.");
  }

  const ids = entries
    .map((entry) => {
      const id =
        typeof entry === "string"
          ? entry
          : ((entry as { id?: unknown; name?: unknown } | null)?.id ??
            (entry as { name?: unknown } | null)?.name);
      return typeof id === "string" ? id.replace(/^models\//, "").trim() : "";
    })
    .filter(Boolean);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}
