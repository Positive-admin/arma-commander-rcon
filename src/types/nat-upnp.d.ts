declare module 'nat-upnp' {
  export interface Client {
    portMapping(
      options: {
        public?: number;
        private?: number;
        ttl?: number;
        description?: string;
        protocol?: string;
      },
      callback: (err: any) => void
    ): void;
    externalIp(callback: (err: any, ip: string) => void): void;
  }

  export function createClient(): Client;
}
