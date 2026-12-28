import { useEffect, useRef } from 'react';
import styles from './ScrollProgressBar.module.css';

export default function ScrollProgressBar() {
  const barRef = useRef(null);
  const ticking = useRef(false);
  const measureQueued = useRef(false);
  const maxScroll = useRef(1);

  useEffect(() => {
    let scrollRafId = null;
    let measureRafId = null;

    const render = () => {
      scrollRafId = null;
      const progress = Math.min(1, window.scrollY / maxScroll.current);
      if (barRef.current) {
        // transform не вызывает перерасчёт layout, в отличие от width
        barRef.current.style.transform = `scaleX(${progress})`;
      }
      ticking.current = false;
    };

    const onScroll = () => {
      if (!ticking.current) {
        ticking.current = true;
        scrollRafId = window.requestAnimationFrame(render);
      }
    };

    // Батчим пересчёт scrollHeight через rAF, чтобы серии загрузок/тостов
    // не вызывали синхронный reflow много раз за один кадр.
    const scheduleMeasure = () => {
      if (measureQueued.current) return;
      measureQueued.current = true;
      measureRafId = window.requestAnimationFrame(() => {
        measureRafId = null;
        measureQueued.current = false;
        maxScroll.current = Math.max(
          1,
          document.documentElement.scrollHeight - window.innerHeight,
        );
        onScroll();
      });
    };

    scheduleMeasure();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', scheduleMeasure, { passive: true });
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(scheduleMeasure)
        : null;
    observer?.observe(document.body);

    return () => {
      if (scrollRafId !== null) {
        window.cancelAnimationFrame(scrollRafId);
        scrollRafId = null;
      }
      if (measureRafId !== null) {
        window.cancelAnimationFrame(measureRafId);
        measureRafId = null;
      }
      ticking.current = false;
      measureQueued.current = false;
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', scheduleMeasure);
      observer?.disconnect();
    };
  }, []);

  return <div ref={barRef} className={styles.progressBar} aria-hidden="true" />;
}
