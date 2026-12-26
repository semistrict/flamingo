import react from "react/package.json" with { type: "json" };
import reactDom from "react-dom/package.json" with { type: "json" };
import own from "./package.json" with { type: "json" };

/** The React that this Flamingo serves, and that its `flamingo/react` is made for. */
export const REACT_VERSIONS = { react: react.version, "react-dom": reactDom.version };

/** The version of this package on npm, `@semistrict/flamingo-react`. */
export const FLAMINGO_REACT_VERSION = own.version;
