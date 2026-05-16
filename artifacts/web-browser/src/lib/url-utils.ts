export function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "https://www.google.com";

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }

  // If it's a search query (no dots, or contains spaces)
  if (!trimmed.includes(".") || trimmed.includes(" ")) {
    return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
  }

  return `https://${trimmed}`;
}
