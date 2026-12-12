import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Boxes, LayoutDashboard, Settings, ShieldCheck, User } from 'lucide-react';
import { MachineView } from './components/Cold_HotEndInsepection/MachineView';
import './index.css';
import './responsive.css';

const TABS = ['Machine View', 'Hot End Inspection', 'Cold End Inspection'];

const PreviewShell: React.FC = () => {
  const [activeTab, setActiveTab] = useState(TABS[0]);

  return (
    <div className="flex min-h-screen flex-col bg-[#F8FAFC] font-sans text-slate-900 antialiased">
      <header className="sticky top-0 z-40 flex h-16 items-center justify-between border-b border-slate-200 bg-white px-4 shadow-xs md:px-6">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-14 items-center justify-center rounded bg-slate-900 text-[10px] font-black tracking-widest text-white">
            VG
          </div>
          <div>
            <h1 className="text-base font-bold leading-none tracking-tight text-slate-900">VITRUM GLASS</h1>
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">ERP SYSTEM</span>
          </div>
        </div>
        <div className="hidden flex-1 items-center justify-center md:flex">
          <h2 className="rounded-full border border-slate-200/80 bg-slate-50 px-5 py-1.5 text-3xl font-bold text-blue-900">
            Hot &amp; Cold Inspection
          </h2>
        </div>
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-blue-600 text-xs font-bold text-white ring-2 ring-blue-100">
            AK
          </div>
          <div className="hidden text-left lg:block">
            <p className="text-xs font-semibold leading-tight text-slate-900">Ashis Kumar</p>
            <p className="text-[10px] leading-tight text-slate-400">Editor</p>
          </div>
        </div>
      </header>

      <div className="flex flex-1 overflow-hidden">
        <aside className="hidden w-16 shrink-0 flex-col items-center gap-2 border-r border-slate-200 bg-white py-4 md:flex">
          {[LayoutDashboard, Boxes, ShieldCheck, User, Settings].map((Icon, index) => (
            <span
              key={index}
              className={`flex h-10 w-10 items-center justify-center rounded-lg ${
                index === 2 ? 'bg-blue-50 text-blue-700' : 'text-slate-400'
              }`}
            >
              <Icon className="h-5 w-5" />
            </span>
          ))}
        </aside>

        <main className="flex-1 overflow-y-auto bg-[#F8FAFC] p-4 md:p-6">
          <div className="mx-auto flex h-full max-w-[1800px] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-200 bg-white px-4 pt-3">
              <div className="flex items-center gap-1 overflow-x-auto">
                {TABS.map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setActiveTab(tab)}
                    className={`relative whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-semibold transition-colors ${
                      activeTab === tab
                        ? 'border-blue-700 text-blue-700'
                        : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-800'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto bg-slate-50/30 p-4 md:p-5">
              {activeTab === 'Machine View' && <MachineView />}
              {activeTab !== 'Machine View' && (
                <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-400">
                  {activeTab} preview shell
                </div>
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
};

createRoot(document.getElementById('root')!).render(<PreviewShell />);
