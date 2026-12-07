import { SELF } from "cloudflare:test";
import { FakeAws } from "@flamingo/fake-aws";

/** The fake AWS account of the Worker tests: AWS fetches the issuer's documents from the Worker under test. */
export const fakeAws = new FakeAws({ fetchIssuer: (url) => SELF.fetch(url) });
