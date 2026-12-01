import type { MetadataRoute } from "next";

// Lets Chrome install the panel as its own Mac app (Dock icon, own window).
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Marshal Factory",
    short_name: "Factory",
    start_url: "/",
    display: "standalone",
    background_color: "#171717",
    theme_color: "#171717",
    icons: [
      { src: "/icon/192", sizes: "192x192", type: "image/png" },
      { src: "/icon/512", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}
