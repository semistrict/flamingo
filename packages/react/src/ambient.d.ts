/** What a site can import besides packages and code, as far as Vite's own types leave it out. */
declare module "*.mdx" {
  const Document: import("react").ComponentType<{ components?: import("flamingo/mdx").MdxComponents }>;
  export default Document;
}
declare module "*.glb" {
  const url: string;
  export default url;
}

/** For stored bindings, whose types pages import. */
declare module "cloudflare:workers" {
  /** What a binding returns for its caller to use as an object: calls go to it where it is. */
  export abstract class RpcTarget {
    readonly __RPC_TARGET_BRAND: never;
  }
}
