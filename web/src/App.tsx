import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { Sidebar, TopBar } from "./components/Shell";
import { jobLabel, summaryText } from "./lib/format";
import { useRoute } from "./lib/hooks";
import { connectLive, onJobFinished } from "./lib/live";
import { toast, Toaster } from "./lib/toast";
import { CompressPage } from "./pages/Compress";
import { DashboardPage } from "./pages/Dashboard";
import { DuplicatesPage } from "./pages/Duplicates";
import { IssuesPage } from "./pages/Issues";
import { JobsPage } from "./pages/Jobs";
import { QuarantinePage } from "./pages/Quarantine";
import { ScanPage } from "./pages/Scan";
import { SettingsPage } from "./pages/Settings";

export function App() {
  const route = useRoute();
  const qc = useQueryClient();

  useEffect(() => {
    connectLive();
    return onJobFinished((job) => {
      // refresh everything the job may have changed
      void qc.invalidateQueries({ predicate: (q) => !["settings", "fs"].includes(String(q.queryKey[0])) });
      const label = jobLabel(job);
      if (job.status === "done") toast.success(`${label} finished`, summaryText(job) || undefined);
      else if (job.status === "failed") toast.error(`${label} failed`, job.error ?? undefined);
      else if (job.status === "cancelled") toast.info(`${label} cancelled`);
    });
  }, [qc]);

  useEffect(() => {
    document.getElementById("main-scroll")?.scrollTo({ top: 0 });
  }, [route]);

  return (
    <div className="flex h-full min-w-[1024px]">
      <Sidebar route={route} />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar route={route} />
        <main id="main-scroll" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[1600px] px-6 py-5">
            {route === "dashboard" && <DashboardPage />}
            {route === "scan" && <ScanPage />}
            {route === "duplicates" && <DuplicatesPage />}
            {route === "compress" && <CompressPage />}
            {route === "quarantine" && <QuarantinePage />}
            {route === "issues" && <IssuesPage />}
            {route === "jobs" && <JobsPage />}
            {route === "settings" && <SettingsPage />}
          </div>
        </main>
      </div>
      <Toaster />
    </div>
  );
}
