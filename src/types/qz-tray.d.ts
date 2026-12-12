declare module 'qz-tray' {
  export interface QzConnectOptions {
    host?: string | string[];
    port?: {
      secure?: number[];
      insecure?: number[];
    };
    usingSecure?: boolean;
    keepAlive?: number;
    retries?: number;
    delay?: number;
  }

  export interface QzPrinterConfig {
    getPrinter(): unknown;
    getOptions(): Record<string, unknown>;
    reconfigure(opts: Record<string, unknown>): void;
  }

  export interface QzRawPrintItem {
    type: 'raw' | 'pixel';
    format: 'command' | 'html' | 'image' | 'pdf';
    flavor?: 'base64' | 'file' | 'hex' | 'plain' | 'xml';
    data: string;
    options?: Record<string, unknown>;
  }

  const qz: {
    version: string;
    websocket: {
      isActive(): boolean;
      connect(options?: QzConnectOptions): Promise<void>;
      disconnect(): Promise<void>;
    };
    printers: {
      find(query?: string): Promise<string | string[]>;
      getDefault(): Promise<string>;
    };
    configs: {
      create(printer: string | Record<string, unknown>, options?: Record<string, unknown>): QzPrinterConfig;
    };
    print(config: QzPrinterConfig, data: Array<string | QzRawPrintItem>): Promise<void>;
    security: {
      setCertificatePromise(
        handler: ((resolve: (cert?: string | null) => void, reject: (err?: unknown) => void) => void) | Promise<string>
      ): void;
      setSignaturePromise(
        factory: (
          toSign: string
        ) => (resolve: (signature?: string) => void, reject: (err?: unknown) => void) => void
      ): void;
    };
    api: {
      showDebug(show: boolean): boolean;
      getVersion(): Promise<string>;
    };
  };

  export default qz;
}
