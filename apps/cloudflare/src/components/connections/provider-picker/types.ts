export type ProviderCategory = "All" | "Productivity" | "Developer" | "AI" | "Payments" | "Custom";

export const PROVIDER_CATEGORIES: readonly ProviderCategory[] = [
  "All",
  "Productivity",
  "Developer",
  "AI",
  "Payments",
  "Custom",
];

export interface ProviderPresentation {
  category: Exclude<ProviderCategory, "All">;
  monogram: string;
  tagline: string;
  accent: string;
  oauthCtaLabel?: string;
  serviceCtaLabel?: string;
  awsOidcCtaLabel?: string;
  awsAccessKeyCtaLabel?: string;
  oauthSteps?: readonly string[];
  serviceSteps?: readonly string[];
  awsOidcSteps?: readonly string[];
  awsAccessKeySteps?: readonly string[];
  bundleLabels?: Readonly<Record<string, string>>;
}

export const DEFAULT_PRESENTATION: ProviderPresentation = {
  category: "Custom",
  monogram: "API",
  tagline: "Connect any HTTPS API with Bearer, HTTP Basic, custom header(s), query keys, or OAuth 2.0 / OIDC.",
  accent: "border-primary/35 bg-primary/12 text-primary",
};
