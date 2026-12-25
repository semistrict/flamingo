import { createContext, use } from "react";
import { useLoad } from "flamingo/react";
import { useGitHub } from "./github.js";

/** `{ me, repos }`, once the viewer's account has loaded. Every page is inside it. */
export const AccountContext = createContext(null);
export const useAccount = () => use(AccountContext);

/** The viewer's GitHub account and repositories, asked for once. */
export function useLoadAccount() {
  const gh = useGitHub();
  return useLoad("account", async () => {
    const [me, repos] = await Promise.all([gh("/user"), gh("/user/repos?sort=pushed&per_page=100")]);
    return { me, repos };
  });
}
