import { ImageResponse } from "next/og";

export const contentType = "image/png";

export function generateImageMetadata() {
  return [192, 512].map((size) => ({ id: String(size), size: { width: size, height: size }, contentType }));
}

export default async function Icon({ id }: { id: Promise<string | number> }) {
  const size = Number(await id);
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#0057ff",
          borderRadius: size * 0.22,
          color: "white",
          fontSize: size * 0.42,
          fontWeight: 700,
          letterSpacing: -size * 0.01,
        }}
      >
        MF
      </div>
    ),
    { width: size, height: size },
  );
}
