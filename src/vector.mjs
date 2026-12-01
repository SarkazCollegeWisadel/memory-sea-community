import { fetchOllama } from "./ollama-local.mjs";

export const model = "bge-m3:latest";
export const dimension = 1024;
export function validVector(v) {
  return (
    Array.isArray(v) &&
    v.length === dimension &&
    v.every((x) => typeof x === "number" && Number.isFinite(Math.fround(x))) &&
    v.some((x) => Math.fround(x) !== 0)
  );
}

export async function embed(texts) {
  const response = await fetchOllama("http://127.0.0.1:11434/api/embed", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(95_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: texts }),
  });
  if (!response.ok)
    throw new Error(
      "Local embedding unavailable. Check Ollama and run ollama pull bge-m3.",
    );
  const { embeddings } = await response.json();
  if (
    !Array.isArray(embeddings) ||
    embeddings.length !== texts.length ||
    !embeddings.every(validVector)
  )
    throw new Error("Invalid embedding batch or dimensions");
  return embeddings;
}

export function cosine(a, b) {
  let dot = 0,
    aa = 0,
    bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return dot / Math.sqrt(aa * bb);
}
