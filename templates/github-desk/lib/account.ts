import { createContext, use } from "react";
import { useLoad, type LoadResult } from "flamingo/react";
import { useGitHub, type Me, type Repo } from "@/lib/github";

export interface Account {
  me: Me;
  repos: Repo[];
}

/** The viewer's account, once it has loaded. Every page is inside it. */
export const AccountContext = createContext<Account | null>(null);

export function useAccount(): Account {
  const account = use(AccountContext);
  if (!account) throw new Error("useAccount() is for the pages, which __root.tsx shows once there is an account.");
  return account;
}

/** The viewer's GitHub account and repositories, asked for once. */
export function useLoadAccount(): LoadResult<Account> {
  const gh = useGitHub();
  return useLoad("account", async () => {
    const [me, repos] = await Promise.all([gh<Me>("/user"), gh<Repo[]>("/user/repos?sort=pushed&per_page=100")]);
    return { me, repos };
  });
}
