import { Button } from "@/components/ui/button";
import { PlusIcon } from "lucide-react";
import { newTask } from "../state/tasks";

/** Opens an empty window. There is nothing to fill in first. */
export const NewTask = () => (
  <Button variant="outline" size="lg" className="rounded-full pr-5 pl-4" onClick={newTask}>
    <PlusIcon /> New task
  </Button>
);
