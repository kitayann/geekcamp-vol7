import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Cloud Run 用：動かすのに必要なファイルだけを .next/standalone にまとめる（Dockerfile で使う）
  output: "standalone",
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
