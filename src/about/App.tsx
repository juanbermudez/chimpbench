import { useCallback, useMemo, useState } from "react";
import { Footer } from "@/components/chrome/Footer";
import {
  DesktopRailToc,
  MobileJumpNav,
  TOC_SECTIONS,
} from "@/components/chrome/RailToc";
import { TopNav } from "@/components/chrome/TopNav";
import type { LightboxImagePayload } from "@/components/media/FigureFrame";
import { LightboxDialog } from "@/components/media/LightboxDialog";
import { BackgroundSection } from "@/components/sections/BackgroundSection";
import { CreditsDocsSection } from "@/components/sections/CreditsDocsSection";
import { DailyRoutineSection } from "@/components/sections/DailyRoutineSection";
import { DecisionsSection } from "@/components/sections/DecisionsSection";
import { FieldDataSection } from "@/components/sections/FieldDataSection";
import { HeroSection } from "@/components/sections/HeroSection";
import { IndividualChimpSection } from "@/components/sections/IndividualChimpSection";
import { ResultsSection } from "@/components/sections/ResultsSection";
import { SocietyExperimentsSection } from "@/components/sections/SocietyExperimentsSection";
import { useGuideData } from "@/data/use-guide-data";
import { useActiveSection } from "@/hooks/use-active-section";
import { useForestSound } from "@/hooks/use-forest-sound";

export function App() {
  const sectionIds = useMemo(() => TOC_SECTIONS.map((s) => s.id), []);
  const activeSection = useActiveSection(sectionIds);
  const sound = useForestSound();
  const guideData = useGuideData();
  const [lightboxImage, setLightboxImage] =
    useState<LightboxImagePayload | null>(null);

  const handleZoom = useCallback((payload: LightboxImagePayload) => {
    setLightboxImage(payload);
  }, []);

  const handleCloseLightbox = useCallback(() => {
    setLightboxImage(null);
  }, []);

  return (
    <div className="about-dark min-h-screen bg-[var(--bg)] text-[var(--ink)]">
      <a
        href="#main"
        className="fixed top-[-80px] left-4 z-50 rounded-[8px] bg-[var(--ink)] px-3.5 py-2 text-[14px] font-semibold text-[var(--bg)] no-underline focus:top-2.5"
      >
        Skip to About
      </a>

      <TopNav
        soundSupported={sound.supported}
        soundOn={sound.isPlaying}
        onToggleSound={sound.toggle}
      />

      <div className="mx-auto max-w-[1160px] px-4 sm:px-8">
        <HeroSection onZoom={handleZoom} />

        <div className="grid grid-cols-1 xl:grid-cols-[172px_minmax(0,1fr)] xl:gap-14">
          <DesktopRailToc activeId={activeSection} />

          <main id="main" className="min-w-0">
            <MobileJumpNav />
            <BackgroundSection onZoom={handleZoom} />
            <IndividualChimpSection onZoom={handleZoom} />
            <DailyRoutineSection onZoom={handleZoom} />
            <DecisionsSection />
            <SocietyExperimentsSection onZoom={handleZoom} />
            <ResultsSection />
            <FieldDataSection guideData={guideData} />
            <CreditsDocsSection />
          </main>
        </div>
      </div>

      <Footer />

      <LightboxDialog image={lightboxImage} onClose={handleCloseLightbox} />
    </div>
  );
}

export default App;
