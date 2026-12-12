export const site = "https://volt-cli.dev";

export const defaultCard = {
  url: new URL("/media/volt-showcase-poster.jpg", site).href,
  alt: "Volt: Your model. Your tools. Your workflow. The Volt CLI, daemon, Iroh, and phone app characters stand together.",
  width: "1920",
  height: "1080",
  type: "image/jpeg",
};

// Starlight and the standalone Astro pages share the same image metadata.
export function socialImageMeta({ url, alt, width, height, type } = defaultCard) {
  return [
    { property: "og:image", content: url },
    { property: "og:image:alt", content: alt },
    { property: "og:image:width", content: width },
    { property: "og:image:height", content: height },
    { property: "og:image:type", content: type },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:image", content: url },
    { name: "twitter:image:alt", content: alt },
  ];
}
