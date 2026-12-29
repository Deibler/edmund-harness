import { PageTitle } from "@/components/PageTitle";
import { Row } from "@/components/Sheet";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { shortWhen } from "@/lib/time";
import type { SignIn } from "@api/chat/types";
import type { ReactNode } from "react";
import { Loaded } from "../parts/Loaded";
import { signOut } from "../state/actions";
import { type Theme, setPreference, usePreference } from "../state/preferences";
import { refresh } from "../state/resource";

const THEMES: Record<Theme, string> = { system: "System", light: "Light", dark: "Dark" };

/** How the site looks in this browser, and every browser that is signed in. */
export default function SettingsPage() {
  const theme = usePreference("theme");
  const hideOnLeave = usePreference("hideOnLeave");
  return (
    <>
      <PageTitle title="Settings" />
      <div className="settings">
        <Section title="In this browser">
          <Row
            right={
              <Tabs value={theme} onValueChange={(v) => setPreference({ theme: v as Theme })}>
                <TabsList aria-label="Appearance">
                  {Object.entries(THEMES).map(([value, label]) => (
                    <TabsTrigger key={value} value={value}>
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            }
          >
            Appearance
          </Row>
          <Row
            right={
              <Switch
                aria-label="Hide when I leave the window"
                checked={hideOnLeave}
                onCheckedChange={(on) => setPreference({ hideOnLeave: on })}
              />
            }
          >
            <p>Hide when I leave the window</p>
            <Small>
              Hide shows a plain notes page in place of the conversation.
              <span className="pointer-coarse:hidden">
                {" "}
                Press Esc twice to hide, and twice again to come back.
              </span>
            </Small>
          </Row>
        </Section>
        <Section title="Signed in">
          <Loaded<{ items: SignIn[] }> from="/sign-ins">
            {({ items }) => <SignIns items={items} />}
          </Loaded>
        </Section>
      </div>
    </>
  );
}

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h2 className="group-title">{title}</h2>
    <div className="line-card px-5 py-4">{children}</div>
  </section>
);

const Small = ({ children }: { children: ReactNode }) => (
  <p className="text-[0.8125rem] text-muted-foreground">{children}</p>
);

function SignIns({ items }: { items: SignIn[] }) {
  const end = async (id: string) => {
    await signOut({ id }).catch(() => {});
    refresh("/sign-ins");
  };
  return (
    <>
      {items.map((s) => (
        <Row
          key={s.id}
          right={
            s.current ? (
              <Small>This browser</Small>
            ) : (
              <Button
                variant="outline"
                size="lg"
                className="rounded-full px-4"
                onClick={() => void end(s.id)}
              >
                Sign out
              </Button>
            )
          }
        >
          <p>{s.label}</p>
          <Small>Last used {shortWhen(s.seenMs)}</Small>
        </Row>
      ))}
      <Button
        variant="destructive"
        size="lg"
        className="mt-4 rounded-full px-4"
        onClick={() => void signOut({ all: true })}
      >
        Sign out everywhere
      </Button>
    </>
  );
}
