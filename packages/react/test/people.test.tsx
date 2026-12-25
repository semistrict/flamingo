import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { FlamingoError, type UserMarker } from "@flamingo/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UserPicker } from "../src/combobox/index.ts";
import { Avatar, AvatarFallback, AvatarGroup, AvatarGroupCount, User, UserAvatar, usePeople, userRef, WhoIsHere } from "../src/index.ts";
import { hueOf, initialsOf } from "../src/people/someone.ts";
import { fakeSite } from "./support/fake-site.ts";
import { renderApp } from "./support/render-app.tsx";

const PEOPLE = [
  { id: "usr_2", name: "Ben Okri" },
  { id: "usr_1", name: "Ada" },
  { id: "usr_3", name: "Cy" },
];

beforeEach(() => {
  // Not there without a layout.
  Element.prototype.scrollIntoView ??= () => {};
});

function withPeople(load: () => Promise<typeof PEOPLE> = async () => PEOPLE) {
  const fake = fakeSite();
  const asked = vi.fn(load);
  fake.setPeople(asked);
  return { fake, asked };
}

describe("User", () => {
  it("shows whoever Flamingo speaks of, however it does", async () => {
    const { fake, asked } = withPeople();
    await renderApp(
      () => (
        <ul>
          <li><User of={{ $user: "usr_2", name: "Ben Okri" }} /></li>
          <li><User of={{ $user: "caller" }} /></li>
          <li><User of={{ id: "usr_9", name: "Dee", agentName: "Coder" }} /></li>
          <li><User of={{ uid: null, name: "A peer" }} /></li>
          <li><User of="Only a name" /></li>
          <li><User of={null} none="Unassigned" /></li>
          <li><User of={undefined} /></li>
        </ul>
      ),
      { fake },
    );
    const names = screen.getAllByRole("listitem").map((item) => item.querySelector(".fl-user-name, .fl-user-none")?.textContent);
    expect(names).toEqual(["Ben Okri", "Ada", "Coder", "A peer", "Only a name", "Unassigned", undefined]);
    expect(screen.getByTitle("Coder, for Dee")).toBeTruthy();
    // All of them came with a name.
    expect(asked).not.toHaveBeenCalled();
  });

  it("looks a mere ID up, once for the page", async () => {
    const { fake, asked } = withPeople();
    await renderApp(() => (<><User of="usr_3" /><User of={{ $user: "usr_2" }} /><User of="usr_gone" /></>), { fake });
    expect(screen.getByText("Cy")).toBeTruthy();
    expect(screen.getByText("Ben Okri")).toBeTruthy();
    expect(screen.getByText("Someone")).toBeTruthy();
    expect(asked).toHaveBeenCalledOnce();
  });

  it("has the name of an avatar alone for screen readers, and says nothing twice", async () => {
    await renderApp(() => (<><UserAvatar of={{ $user: "usr_2", name: "Ben Okri" }} /><User of="Cy" /></>));
    expect(screen.getByRole("img", { name: "Ben Okri" }).textContent).toBe("BO");
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });

  it("makes initials and a color of a name", () => {
    expect(["Ada Lovelace", "ada", "Jean-Luc de la Cruz", "x", "  ", "李 小龙", "🦩 Bird"].map(initialsOf)).toEqual(["AL", "AD", "JC", "X", "?", "李小", "🦩B"]);
    expect(hueOf("usr_2")).toBe(hueOf("usr_2"));
    expect(new Set(Array.from({ length: 60 }, (_, i) => hueOf(`usr_${i}`)))).toEqual(new Set([1, 2, 3, 4, 5, 6]));
  });
});

describe("usePeople", () => {
  it("says why there are none, and asks again", async () => {
    let allowed = false;
    const { fake } = withPeople(async () => {
      if (!allowed) throw new FlamingoError("FORBIDDEN_SCOPE", "Guests cannot see them.");
      return PEOPLE;
    });
    await renderApp(() => {
      const { people, byId, error, loading, reload } = usePeople();
      return <button onClick={reload}>{loading ? "…" : (error?.message ?? `${people.length}, ${byId.get("usr_3")?.name}`)}</button>;
    }, { fake });
    expect(screen.getByRole("button").textContent).toBe("Guests cannot see them.");
    allowed = true;
    await userEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("button").textContent).toBe("3, Cy");
  });
});

describe("userRef", () => {
  it("points at anyone Flamingo gives, by ID", () => {
    expect(userRef("usr_1")).toEqual({ $user: "usr_1" });
    expect(userRef(PEOPLE[0]!)).toEqual({ $user: "usr_2", name: "Ben Okri" });
    expect(userRef({ uid: "usr_1", name: null })).toEqual({ $user: "usr_1" });
    expect(userRef({ $user: "usr_3", name: "Cy" })).toEqual({ $user: "usr_3", name: "Cy" });
  });
});

describe("UserPicker", () => {
  const options = () => screen.getAllByRole("option").map((option) => option.querySelector(".fl-user-name")!.textContent);

  it("finds a person by name, the viewer first, and gives what to write", async () => {
    const { fake } = withPeople();
    const chosen = vi.fn();
    await renderApp(() => {
      const [value, setValue] = useState<UserMarker | null>(null);
      return <UserPicker aria-label="Assignee" value={value} onValueChange={(next) => (chosen(next), setValue(next))} />;
    }, { fake });
    const user = userEvent.setup();
    const input = screen.getByRole("combobox", { name: "Assignee" }) as HTMLInputElement;
    await user.click(input);
    expect(options()).toEqual(["Ada", "Ben Okri", "Cy"]);
    await user.type(input, "okr{Enter}");
    expect(chosen).toHaveBeenLastCalledWith({ $user: "usr_2", name: "Ben Okri" });
    expect(input.value).toBe("Ben Okri");
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(chosen).toHaveBeenLastCalledWith(null);
  });

  it("keeps someone who has left, and shows a name that is only text", async () => {
    const { fake } = withPeople();
    await renderApp(() => (<><UserPicker aria-label="Owner" value={{ $user: "usr_left", name: "Lea" }} /><UserPicker aria-label="Old" value="Maya" /></>), { fake });
    expect((screen.getByRole("combobox", { name: "Owner" }) as HTMLInputElement).value).toBe("Lea");
    const old = screen.getByRole("combobox", { name: "Old" }) as HTMLInputElement;
    expect([old.value, old.placeholder]).toEqual(["", "Maya"]);
    await userEvent.click(screen.getByRole("combobox", { name: "Owner" }));
    expect(options()).toContain("Lea");
  });

  it("chooses several, as chips", async () => {
    const { fake } = withPeople();
    const chosen = vi.fn();
    await renderApp(() => {
      const [value, setValue] = useState<UserMarker[]>([{ $user: "usr_3", name: "Cy" }]);
      return <UserPicker multiple aria-label="Reviewers" value={value} onValueChange={(next) => (chosen(next), setValue(next))} />;
    }, { fake });
    const user = userEvent.setup();
    await user.type(screen.getByRole("combobox", { name: "Reviewers" }), "ben{Enter}");
    expect(chosen).toHaveBeenLastCalledWith([{ $user: "usr_3", name: "Cy" }, { $user: "usr_2", name: "Ben Okri" }]);
    await user.click(within(screen.getByLabelText("Cy")).getByRole("button", { name: "Remove" }));
    expect(chosen).toHaveBeenLastCalledWith([{ $user: "usr_2", name: "Ben Okri" }]);
  });

  it("says why there is nobody to choose", async () => {
    const { fake } = withPeople(async () => {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Guests cannot see them.");
    });
    await renderApp(() => <UserPicker aria-label="Assignee" />, { fake });
    await userEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText(/^Guests cannot see them\./)).toBeTruthy();
  });
});

describe("WhoIsHere", () => {
  const peer = (peerId: string, uid: string, name: string, agent: unknown = null) => ({ peerId, uid, name, initials: "", joinedAt: 0, updatedAt: 0, state: {}, agent });

  it("shows each of the others once, and how many do not fit", async () => {
    const { fake } = await renderApp(() => <WhoIsHere room="issues/1" max={3} />);
    expect(screen.queryByRole("group")).toBeNull();
    const self = peer("p0", "usr_1", "Ada");
    const others = [peer("p1", "usr_1", "Ada"), peer("p2", "usr_2", "Ben Okri"), peer("p3", "usr_2", "Ben Okri"), peer("p4", "usr_1", "Ada", { id: "agt_1", name: "Coder", kind: "coding" })];
    act(() => fake.rooms[0]!.set({ status: "live", self, others } as never));
    const names = () => within(screen.getByRole("group", { name: "Here now" })).getAllByRole("img").map((img) => img.getAttribute("aria-label"));
    expect(fake.rooms[0]!.name).toBe("issues/1");
    expect(names()).toEqual(["Ben Okri", "Coder, for Ada"]);
    act(() => fake.rooms[0]!.set({ others: ["a", "b", "c", "d"].map((id) => peer(id, `usr_${id}`, id)) } as never));
    expect(names()).toEqual(["a", "b"]);
    expect(screen.getByLabelText("and 2 more").textContent).toBe("+2");
  });
});

describe("Avatar", () => {
  it("takes the size of its group", async () => {
    await renderApp(() => (
      <AvatarGroup size="lg"><Avatar><AvatarFallback>AB</AvatarFallback></Avatar><AvatarGroupCount>+2</AvatarGroupCount></AvatarGroup>
    ));
    expect(screen.getByText("AB").parentElement!.className).toContain("fl-avatar-lg");
    expect(screen.getByText("+2").className).toContain("fl-avatar-lg");
  });
});
