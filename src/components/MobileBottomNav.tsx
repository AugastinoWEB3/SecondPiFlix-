import React from 'react';
import { Home, Film, Tv, Search, Bookmark, Sparkles } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useTranslation } from '../lib/i18n';

export const MobileBottomNav: React.FC = () => {
  const { activeTab, setActiveTab } = useApp();
  const { t } = useTranslation();

  const navItems = [
    { id: 'home', label: t('home', 'Home'), icon: <Home className="w-5 h-5" /> },
    { id: 'movies', label: t('movies', 'Movies'), icon: <Film className="w-5 h-5" /> },
    { id: 'series', label: t('series', 'Series'), icon: <Tv className="w-5 h-5" /> },
    { id: 'search', label: t('search', 'Search'), icon: <Search className="w-5 h-5" /> },
    { id: 'watchlist', label: t('myList', 'My List'), icon: <Bookmark className="w-5 h-5" /> },
    { id: 'premium', label: 'VIP', icon: <Sparkles className="w-5 h-5 text-amber-400" /> }
  ];

  return (
    <nav
      id="mobile-bottom-nav"
      aria-label="Bottom Navigation"
      className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-[#0c0d14]/95 backdrop-blur-xl border-t border-zinc-800/80 px-2 py-2 safe-area-pb"
    >
      <div className="flex items-center justify-around">
        {navItems.map(item => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              id={`bottom-nav-${item.id}`}
              aria-label={item.label}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => setActiveTab(item.id as any)}
              className={`flex flex-col items-center justify-center flex-1 min-w-0 py-1 rounded-xl transition cursor-pointer touch-manipulation select-none ${
                isActive
                  ? 'text-purple-400 font-bold scale-105'
                  : 'text-zinc-500 hover:text-zinc-300 font-medium'
              }`}
            >
              <div className="relative pointer-events-none">
                {item.icon}
                {isActive && (
                  <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-purple-500" />
                )}
              </div>
              <span className="text-[10px] mt-1 tracking-tight font-medium pointer-events-none truncate max-w-full px-0.5">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};
