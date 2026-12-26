# avr-blocking-report

Отдельная CLI-утилита для AVR8-прошивок на C: она находит в сгенерированном
ассемблере критические участки, которые сохраняют/восстанавливают `SREG` и
маскируют прерывания, и показывает минимальный и максимальный размер участка,
а также минимальную и максимальную добавочную задержку прерываний.

Утилита выросла из расширения
[StainlessC для VS Code](https://github.com/JobsonAndrew/StainlessC): она работает
и с обычными C-прошивками, и с проектами StainlessC. Исходники компилируются выбранным
`avr-gcc` в ассемблер, после чего анализируется поток управления и такты
инструкций. Уже собранный `.elf` утилита не читает.

## Что ищется

Критическим считается участок, где в ассемблере есть последовательность

```asm
in   rX,__SREG__
cli
...
out  __SREG__,rX
```

Такие последовательности генерируют:

- атомарные операторы и `@critical` StainlessC;
- AVR-LibC `ATOMIC_BLOCK(ATOMIC_RESTORESTATE)` и другие макросы, сохраняющие
  `SREG`;
- ручной inline asm с сохранением/восстановлением `SREG`.

Обычные `cli()` / `sei()` без сохранения `SREG` не распознаются. Не
раскрываются и операции C11 `_Atomic`, если компилятор превращает их в вызовы
`libatomic`/`libgcc`: такие вызовы видны в отчёте только как `calls`.

## Требования

- Node.js 18 или новее.
- AVR GCC. Подходит обычный `avr-gcc`, а также тулчейн StainlessC.
- Заголовки AVR-LibC нужны только для исходников, которые их подключают.
- На Windows компилятору StainlessC нужен runtime MSYS2. Путь к нему можно
  задать через `--msys2-bin`; по умолчанию проверяется `C:\msys64\usr\bin`.

## Установка

Из каталога репозитория:

```bash
npm install -g .
```

После этого доступна команда `avr-blocking-report`. Без глобальной установки
можно запускать напрямую:

```bash
node bin/avr-blocking-report.js --help
```

## Использование

Один C-файл:

```bash
avr-blocking-report --mcu atmega328pb --f-cpu 16000000UL main.c
```

Несколько файлов или каталог с исходниками:

```bash
avr-blocking-report --mcu atmega328p -I include -D F_CPU=16000000UL src
```

Каталог сканируется рекурсивно; учитываются только файлы `.c`, `.scl` и
`.sclang`. Служебные каталоги `.git`, `.vs` и `node_modules` пропускаются.

Проект с манифестом `sclang.project.json`:

```bash
avr-blocking-report --project sclang.project.json
```

Явно указанный тулчейн:

```bash
avr-blocking-report \
  --avr-gcc C:\sclang-toolchain\bin\avr-gcc.exe \
  --msys2-bin C:\msys64\usr\bin \
  --mcu atmega328pb main.c
```

Если `avr-gcc` уже есть в `PATH`, `--avr-gcc` не нужен. Порядок поиска
компилятора: `--avr-gcc`, переменная `AVR_GCC`, `avr-gcc` в `PATH`, затем
тулчейн StainlessC по умолчанию (`C:\sclang-toolchain` на Windows,
`~/sclang-toolchain` на macOS/Linux).

В репозитории есть готовый пример:

```bash
avr-blocking-report --mcu atmega328pb --f-cpu 16000000UL examples/atomic_block.c
```

## Параметры

| Параметр | Описание |
|---|---|
| `--mcu <name>` | Целевой AVR-микроконтроллер. Обязателен, если его нет в манифесте. |
| `--f-cpu <value>` | Добавляет `-DF_CPU=<value>` компилятору и отчёту. |
| `--optimization <flag>` | Флаг оптимизации, по умолчанию `-Os`. |
| `-I`, `--include <dir>` | Добавить каталог заголовков. Можно повторять. |
| `-D`, `--define <macro>` | Добавить макроопределение. Можно повторять. |
| `--cflag <flag>` | Передать произвольный флаг `avr-gcc`. Можно повторять. |
| `--project <file>` | Взять источники и флаги из `sclang.project.json`. |
| `--avr-gcc <path>` | Путь к исполняемому файлу `avr-gcc`. |
| `--msys2-bin <dir>` | Каталог `usr/bin` MSYS2 на Windows. |
| `-h`, `--help` | Показать справку. |
| `-V`, `--version` | Показать версию. |

Переменные окружения `AVR_GCC` и `MSYS2_BIN` используются как запасные
варианты для соответствующих параметров.

`--project` нельзя сочетать с позиционными файлами/каталогами. Поля манифеста
`mcu`, `optimization`, `includeDirectories` и `compilerFlags` учитываются;
`linkerFlags` не используются, потому что отчёт строится до линковки. Параметры
`--mcu`, `--optimization`, `--include`, `--define`, `--cflag` и `--f-cpu`
дополняют или переопределяют манифест.

## Формат отчёта

Для каждого участка показываются:

- функция и строка исходника;
- `outer` или `nested`;
- минимальный и максимальный размер;
- минимальная и максимальная задержка в тактах и времени;
- предупреждения `calls`, `unknown`, `loop`, `incomplete`.

Пример:

```text
Blocking report
Target: atmega328pb, -Os
Input: main.c
F_CPU: 16000000 Hz (from --f-cpu: -DF_CPU=16000000UL)
Blocking regions: 1 (outermost 1, nested 0)
  C:\work\main.c:8  main  #1 [outer]  size 16 B  delay 375 ns (6 cycles)
Summary:
  all regions: size 16 B, delay 375 ns (6 cycles)
  outermost regions (added interrupt delay): size 16 B, delay 375 ns (6 cycles)
Notes:
  size = bytes from in SREG through matching out SREG on a path.
  delay = cycles from after cli through matching out SREG.
  nested regions are included in their parent path.
  cycles use classic AVR8 timing from pre-link assembly.
```

- **Размер** — байты инструкций от `in SREG` до соответствующего `out SREG`
  на пути исполнения. В него входят начальные `in`/`cli`.
- **Задержка** — такты от завершения `cli` до соответствующего `out SREG`.
  Начальные `in`/`cli` в задержку не входят, поскольку прерывания в это время
  ещё разрешены.
- Ветвления анализируются по CFG, поэтому размер и задержка могут быть
  диапазоном.
- Вложенные участки входят в путь внешнего. Для оценки добавочной задержки
  используйте строку `outermost`.
- Цикл внутри участка делает максимум неограниченным (`unbounded`).
- Вызовы функций помечаются, но их тела не раскрываются.
- `F_CPU` берётся из последнего эффективного `-DF_CPU=...` среди флагов
  компиляции; если его нет, используется 16 МГц. `--f-cpu` просто добавляет
  такой флаг.

## Ограничения

- Анализируется ассемблер до линковки: релаксация переходов и удаление секций
  линкером не учитываются.
- Такты считаются по классической таблице AVR8. Для AVRxt/XMEGA возможны
  отличия.
- Распознаётся только паттерн с сохранением/восстановлением `SREG`.
- Нет разбора Makefile/CMake/PlatformIO: источники и флаги нужно передать
  явно или описать в `sclang.project.json`.
- Файлы `.scl`/`.sclang` можно анализировать только компилятором StainlessC.
  Обычный C-код компилируется любым совместимым `avr-gcc`.

## Разработка

```bash
npm test
```

Интеграционные тесты компилируют временные C-файлы и пропускаются, если
рабочий `avr-gcc` не найден. Внешних npm-зависимостей у утилиты и тестов нет.

## Лицензия

MIT — см. [LICENSE](LICENSE).
