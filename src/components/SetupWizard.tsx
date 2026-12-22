/**
 * SETUP WIZARD UI COMPONENT (Мастер первичной настройки сервера)
 * 
 * Трехшаговый мастер настройки (Tailwind CSS, motion):
 * - Шаг 1 (DatabaseStep): Настройка и проверка подключения к MySQL (/api/setup/test-db & /api/setup/configure-db).
 * - Шаг 2 (MasterAdminStep): Регистрация главного Мастер-Администратора (/api/setup/create-master).
 * - Шаг 3 (FinishStep): Успешное завершение и переход в панель управления.
 */

import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Database,
  UserCheck,
  CheckCircle2,
  Server,
  Lock,
  User,
  Check,
  ArrowRight,
  ShieldAlert,
  Loader2,
  KeyRound,
} from 'lucide-react';

interface SetupWizardProps {
  onSetupCompleted: () => void;
  apiBaseUrl?: string;
}

export const SetupWizard: React.FC<SetupWizardProps> = ({
  onSetupCompleted,
  apiBaseUrl = '',
}) => {
  const [currentStep, setCurrentStep] = useState<number>(1);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [successMsg, setSuccessMsg] = useState<string>('');

  // Step 1: Database state
  const [dbHost, setDbHost] = useState<string>('127.0.0.1');
  const [dbPort, setDbPort] = useState<string>('3306');
  const [dbUser, setDbUser] = useState<string>('root');
  const [dbPassword, setDbPassword] = useState<string>('');
  const [dbName, setDbName] = useState<string>('arma_commander');
  const [isDbTested, setIsDbTested] = useState<boolean>(false);

  // Step 2: Master Admin state
  const [adminLogin, setAdminLogin] = useState<string>('master');
  const [adminName, setAdminName] = useState<string>('Главный Администратор');
  const [adminPassword, setAdminPassword] = useState<string>('');
  const [adminConfirmPassword, setAdminConfirmPassword] = useState<string>('');

  const handleTestDatabase = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMsg('');
    setSuccessMsg('');

    try {
      const res = await fetch(`${apiBaseUrl}/api/setup/test-db`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: dbHost.trim(),
          port: Number(dbPort) || 3306,
          user: dbUser.trim(),
          password: dbPassword,
          database: dbName.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Ошибка проверки подключения к БД');
      }
      setIsDbTested(true);
      setSuccessMsg('Соединение с MySQL успешно установлено!');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Не удалось подключиться к базе данных');
      setIsDbTested(false);
    } finally {
      setIsLoading(false);
    }
  };

  const handleConfigureDatabase = async () => {
    setIsLoading(true);
    setErrorMsg('');
    setSuccessMsg('');

    try {
      const res = await fetch(`${apiBaseUrl}/api/setup/configure-db`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: dbHost.trim(),
          port: Number(dbPort) || 3306,
          user: dbUser.trim(),
          password: dbPassword,
          database: dbName.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Ошибка сохранения конфигурации БД');
      }
      setSuccessMsg('База данных сконфигурирована и миграции выполнены.');
      setTimeout(() => {
        setCurrentStep(2);
        setSuccessMsg('');
      }, 500);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Ошибка сохранения конфигурации');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCreateMasterAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');

    if (!adminLogin.trim() || !adminPassword) {
      setErrorMsg('Укажите логин и пароль администратора');
      return;
    }
    if (adminPassword !== adminConfirmPassword) {
      setErrorMsg('Введенные пароли не совпадают');
      return;
    }
    if (adminPassword.length < 6) {
      setErrorMsg('Пароль должен содержать не менее 6 символов');
      return;
    }

    setIsLoading(true);
    try {
      const res = await fetch(`${apiBaseUrl}/api/setup/create-master`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          login: adminLogin.trim(),
          name: adminName.trim() || adminLogin.trim(),
          password: adminPassword,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Ошибка создания мастер-администратора');
      }
      setSuccessMsg('Мастер-администратор успешно создан!');
      setTimeout(() => {
        setCurrentStep(3);
        setSuccessMsg('');
      }, 600);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Ошибка регистрации главного администратора');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-4 selection:bg-amber-500 selection:text-black">
      <div className="w-full max-w-xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl p-6 md:p-8 space-y-6">
        {/* Header & Progress Indicator */}
        <div className="text-center space-y-3">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-400 mb-1">
            <Server className="w-7 h-7" />
          </div>
          <h1 className="text-2xl font-black tracking-tight text-white">
            Arma Commander Setup
          </h1>
          <p className="text-xs text-slate-400 max-w-sm mx-auto">
            Первичная инициализация управляющего сервера и базы данных
          </p>

          {/* 3 Steps Indicator Dots */}
          <div className="flex items-center justify-center space-x-3 pt-3">
            {[1, 2, 3].map((step) => {
              const isActive = currentStep === step;
              const isPassed = currentStep > step;
              return (
                <div key={step} className="flex items-center space-x-3">
                  <div
                    className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold text-xs transition-all ${
                      isActive
                        ? 'bg-amber-500 text-black shadow-lg shadow-amber-500/20 scale-105'
                        : isPassed
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        : 'bg-slate-800 text-slate-500 border border-slate-700'
                    }`}
                  >
                    {isPassed ? <Check className="w-4 h-4 text-emerald-400" /> : step}
                  </div>
                  {step < 3 && (
                    <div
                      className={`w-10 h-0.5 transition-colors ${
                        currentStep > step ? 'bg-emerald-500/40' : 'bg-slate-800'
                      }`}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Error / Success Banners */}
        {errorMsg && (
          <div className="p-3.5 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-mono flex items-center space-x-2.5">
            <ShieldAlert className="w-4 h-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
        )}
        {successMsg && (
          <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-mono flex items-center space-x-2.5">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* Step Content with Motion */}
        <AnimatePresence mode="wait">
          {/* STEP 1: DATABASE */}
          {currentStep === 1 && (
            <motion.form
              key="step1"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              transition={{ duration: 0.25 }}
              onSubmit={handleTestDatabase}
              className="space-y-4"
            >
              <div className="flex items-center space-x-2 text-sm font-bold text-amber-400 pb-1 border-b border-slate-800">
                <Database className="w-4 h-4" />
                <span>Шаг 1: Подключение к базе данных MySQL / MariaDB</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2 space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Хост MySQL (Host)</label>
                  <input
                    type="text"
                    value={dbHost}
                    onChange={(e) => {
                      setDbHost(e.target.value);
                      setIsDbTested(false);
                    }}
                    required
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                    placeholder="127.0.0.1"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Порт</label>
                  <input
                    type="number"
                    value={dbPort}
                    onChange={(e) => {
                      setDbPort(e.target.value);
                      setIsDbTested(false);
                    }}
                    required
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                    placeholder="3306"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">Имя базы данных (Database)</label>
                <input
                  type="text"
                  value={dbName}
                  onChange={(e) => {
                    setDbName(e.target.value);
                    setIsDbTested(false);
                  }}
                  required
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                  placeholder="arma_commander"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Пользователь (User)</label>
                  <input
                    type="text"
                    value={dbUser}
                    onChange={(e) => {
                      setDbUser(e.target.value);
                      setIsDbTested(false);
                    }}
                    required
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                    placeholder="root"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Пароль (Password)</label>
                  <input
                    type="password"
                    value={dbPassword}
                    onChange={(e) => {
                      setDbPassword(e.target.value);
                      setIsDbTested(false);
                    }}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                    placeholder="••••••••"
                  />
                </div>
              </div>

              <div className="pt-3 flex items-center justify-between gap-3">
                <button
                  type="submit"
                  disabled={isLoading}
                  className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-all flex items-center space-x-2 cursor-pointer disabled:opacity-50"
                >
                  {isLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Проверить соединение</span>
                </button>

                {isDbTested && (
                  <button
                    type="button"
                    onClick={handleConfigureDatabase}
                    disabled={isLoading}
                    className="px-6 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-extrabold transition-all flex items-center space-x-2 cursor-pointer shadow-lg shadow-emerald-500/20"
                  >
                    <span>Далее</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                )}
              </div>
            </motion.form>
          )}

          {/* STEP 2: MASTER ADMIN */}
          {currentStep === 2 && (
            <motion.form
              key="step2"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              transition={{ duration: 0.25 }}
              onSubmit={handleCreateMasterAdmin}
              className="space-y-4"
            >
              <div className="flex items-center space-x-2 text-sm font-bold text-amber-400 pb-1 border-b border-slate-800">
                <UserCheck className="w-4 h-4" />
                <span>Шаг 2: Создание главного Мастер-Администратора</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Логин (Login)</label>
                  <div className="relative">
                    <User className="absolute left-3.5 top-3 w-4 h-4 text-slate-500" />
                    <input
                      type="text"
                      value={adminLogin}
                      onChange={(e) => setAdminLogin(e.target.value)}
                      required
                      className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                      placeholder="master"
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Имя / Никнейм</label>
                  <input
                    type="text"
                    value={adminName}
                    onChange={(e) => setAdminName(e.target.value)}
                    required
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                    placeholder="Главный Администратор"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">Пароль (Password)</label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-500" />
                  <input
                    type="password"
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    required
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                    placeholder="Минимум 6 символов"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">Подтвердите пароль</label>
                <div className="relative">
                  <KeyRound className="absolute left-3.5 top-3 w-4 h-4 text-slate-500" />
                  <input
                    type="password"
                    value={adminConfirmPassword}
                    onChange={(e) => setAdminConfirmPassword(e.target.value)}
                    required
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-amber-500 transition-colors"
                    placeholder="Повторите пароль"
                  />
                </div>
              </div>

              <div className="pt-3 flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setCurrentStep(1)}
                  className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-all cursor-pointer"
                >
                  Назад
                </button>
                <button
                  type="submit"
                  disabled={isLoading}
                  className="px-6 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-extrabold transition-all flex items-center space-x-2 cursor-pointer shadow-lg shadow-amber-500/20 disabled:opacity-50"
                >
                  {isLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Создать Мастер-Админа</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </motion.form>
          )}

          {/* STEP 3: FINISH */}
          {currentStep === 3 && (
            <motion.div
              key="step3"
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.3 }}
              className="text-center space-y-6 py-2"
            >
              <div className="w-20 h-20 rounded-3xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-400 mx-auto flex items-center justify-center shadow-xl shadow-emerald-500/10">
                <CheckCircle2 className="w-10 h-10" />
              </div>

              <div className="space-y-2">
                <h2 className="text-xl font-black text-white">Установка завершена!</h2>
                <p className="text-xs text-slate-300 max-w-sm mx-auto leading-relaxed">
                  База данных успешно инициализирована, конфигурация зашифрована в безопасном хранилище, а главный Мастер-Администратор создан.
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs text-left space-y-1 font-mono">
                <div className="font-bold flex items-center space-x-1.5">
                  <ShieldAlert className="w-4 h-4 shrink-0 text-amber-400" />
                  <span>Важное предупреждение:</span>
                </div>
                <p className="text-[11px] text-amber-200/90 pl-5">
                  Обязательно сохраните учетные данные администратора в надежном месте. Восстановление доступа осуществляется через прямой доступ к базе данных MySQL.
                </p>
              </div>

              <button
                type="button"
                onClick={onSetupCompleted}
                className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-black text-sm transition-all shadow-xl shadow-amber-500/25 flex items-center justify-center space-x-2 cursor-pointer"
              >
                <span>Перейти в панель управления</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
};
