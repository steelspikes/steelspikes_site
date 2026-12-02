import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Genera .next/standalone: server.js + solo los node_modules necesarios (ideal para Docker)
  output: "standalone",
};

export default nextConfig;
