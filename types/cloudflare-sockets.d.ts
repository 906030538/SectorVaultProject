// cloudflare:sockets 的最小类型声明
// 仓库未把 @cloudflare/workers-types 引入 tsconfig，这里只声明
// functions/api/video-info.ts 用到的部分。本文件放在 functions/ 之外，
// 避免 Pages Functions 把它当成一个路由文件。

declare module 'cloudflare:sockets' {
  export interface Socket {
    opened: Promise<unknown>;
    closed: Promise<unknown>;
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    close(): Promise<void>;
  }

  export function connect(
    address: { hostname: string; port: number },
    options?: { secureTransport?: 'on' | 'off' | 'starttls' },
  ): Socket;
}
