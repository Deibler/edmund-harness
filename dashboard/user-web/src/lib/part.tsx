import { type ComponentType, lazy, useState } from "react";

type Module = { default: ComponentType };

/**
 * A part of the site that is fetched on its own. Once it is here it opens
 * within the press that asked for it, and not a moment later: a phone shows
 * its keyboard for a field only while it is being touched.
 */
export function part(load: () => Promise<Module>) {
  let here: Module | undefined;
  const fetch = async () => {
    here ??= await load();
    return here;
  };
  const Later: ComponentType = lazy(fetch);
  function Part() {
    const [Now] = useState<ComponentType>(() => here?.default ?? Later);
    return <Now />;
  }
  return { Part, fetch };
}
