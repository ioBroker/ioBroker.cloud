/**
 * What cloud reports to the system health of admin (message `getHealth`, `common.supportedMessages.health`): what
 * only the adapter knows. A finding is a condition, not an event: it is reported as long as it is true, and admin
 * drops it when it is no longer reported.
 *
 * Whether an instance runs is checked by admin itself: here only what keeps the cloud from using it.
 */

import { FREE_ACCESS_ANNOUNCEMENT } from './freeAccess';

type Languages = 'en' | 'de' | 'ru' | 'pt' | 'nl' | 'fr' | 'it' | 'es' | 'pl' | 'uk' | 'zh-cn';
type Texts = Record<Languages, string>;

/** One finding, as admin wants it */
export interface HealthFinding {
    check: string;
    severity: 'error' | 'warning' | 'info';
    lens?: 'running' | 'config' | 'devices' | 'security' | 'recovery' | 'tidy';
    subject?: string;
    title: Texts;
    message: Texts;
    link?: string;
}

/** An instance the cloud forwards to */
export interface CloudTarget {
    /** What it is for: the web instance has to be selected, admin and lovelace are optional */
    name: 'web' | 'admin' | 'lovelace';
    /** As in the settings, e.g. `system.adapter.web.0`; empty or `false` if none is selected */
    instance: string | false | undefined;
    /** Its object, `null` if it does not exist */
    obj: {
        common?: { enabled?: boolean; host?: string };
        native?: { auth?: boolean; secure?: boolean };
    } | null;
}

/** What the adapter knows, see {@link healthFindings} */
export interface HealthInput {
    /** The server rejected user name or password: the adapter does not connect until the settings change */
    loginRejected: boolean;
    /** The server of the account, `iobroker.pro` or `iobroker.net` */
    server: string;
    /** The host the cloud adapter runs on: it reaches the instances on its own host only */
    host: string;
    /** It uses the free remote access of iobroker.net, which ends soon */
    freeAccessEnds?: boolean;
    /** The instances the cloud forwards to; empty while it does not connect */
    targets: CloudTarget[];
}

type TargetProblem = 'notSelected' | 'missing' | 'auth' | 'secure' | 'otherHost' | 'disabled';

const LANGUAGES: Languages[] = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

const TEXTS: Record<
    'loginRejectedTitle' | 'loginRejected' | 'freeAccessTitle' | 'freeAccess' | 'targetTitle' | TargetProblem,
    Texts
> = {
    loginRejectedTitle: {
        en: 'Logins that are rejected',
        de: 'Abgelehnte Anmeldungen',
        ru: 'Отклонённые входы',
        pt: 'Logins rejeitados',
        nl: 'Geweigerde aanmeldingen',
        fr: 'Connexions refusées',
        it: 'Accessi rifiutati',
        es: 'Inicios de sesión rechazados',
        pl: 'Odrzucone logowania',
        uk: 'Відхилені входи',
        'zh-cn': '被拒绝的登录',
    },
    loginRejected: {
        en: 'The cloud adapter cannot log in to %s: wrong user name or password, or the account is on %o',
        de: 'Der Cloud-Adapter kann sich nicht bei %s anmelden: falscher Benutzername oder falsches Passwort, oder das Konto ist auf %o',
        ru: 'Адаптер cloud не может войти в %s: неверное имя пользователя или пароль, либо учётная запись находится на %o',
        pt: 'O adaptador cloud não consegue fazer login em %s: usuário ou senha incorretos, ou a conta está em %o',
        nl: 'De cloud-adapter kan niet inloggen bij %s: verkeerde gebruikersnaam of wachtwoord, of het account staat op %o',
        fr: "L'adaptateur cloud ne peut pas se connecter à %s : nom d'utilisateur ou mot de passe incorrect, ou le compte est sur %o",
        it: "L'adattatore cloud non riesce ad accedere a %s: nome utente o password errati, oppure l'account è su %o",
        es: 'El adaptador cloud no puede iniciar sesión en %s: usuario o contraseña incorrectos, o la cuenta está en %o',
        pl: 'Adapter cloud nie może zalogować się do %s: błędna nazwa użytkownika lub hasło albo konto jest na %o',
        uk: 'Адаптер cloud не може увійти до %s: неправильне імʼя користувача або пароль, або обліковий запис на %o',
        'zh-cn': 'cloud 适配器无法登录 %s：用户名或密码错误，或者该账户在 %o 上',
    },
    freeAccessTitle: {
        en: 'Services that end soon',
        de: 'Dienste, die bald enden',
        ru: 'Сервисы, которые скоро закончатся',
        pt: 'Serviços que terminam em breve',
        nl: 'Diensten die binnenkort eindigen',
        fr: 'Services qui prennent bientôt fin',
        it: 'Servizi che terminano a breve',
        es: 'Servicios que terminan pronto',
        pl: 'Usługi, które wkrótce się skończą',
        uk: 'Сервіси, які скоро завершаться',
        'zh-cn': '即将结束的服务',
    },
    freeAccess: {
        en: 'The free remote access via iobroker.net ends on 28 February 2027. Remote access remains available on iobroker.pro',
        de: 'Der kostenlose Fernzugriff über iobroker.net endet am 28.02.2027. Auf iobroker.pro gibt es den Fernzugriff weiterhin',
        ru: 'Бесплатный удалённый доступ через iobroker.net заканчивается 28.02.2027. На iobroker.pro удалённый доступ остаётся',
        pt: 'O acesso remoto gratuito via iobroker.net termina em 28/02/2027. O acesso remoto continua disponível em iobroker.pro',
        nl: 'De gratis toegang op afstand via iobroker.net eindigt op 28-02-2027. Op iobroker.pro blijft toegang op afstand beschikbaar',
        fr: "L'accès à distance gratuit via iobroker.net prend fin le 28/02/2027. L'accès à distance reste disponible sur iobroker.pro",
        it: "L'accesso remoto gratuito tramite iobroker.net termina il 28/02/2027. L'accesso remoto resta disponibile su iobroker.pro",
        es: 'El acceso remoto gratuito a través de iobroker.net termina el 28/02/2027. El acceso remoto sigue disponible en iobroker.pro',
        pl: 'Bezpłatny dostęp zdalny przez iobroker.net kończy się 28.02.2027. Na iobroker.pro dostęp zdalny pozostaje dostępny',
        uk: 'Безкоштовний віддалений доступ через iobroker.net завершується 28.02.2027. На iobroker.pro віддалений доступ залишається',
        'zh-cn': '通过 iobroker.net 的免费远程访问将于 2027 年 2 月 28 日结束。iobroker.pro 上仍可使用远程访问',
    },
    targetTitle: {
        en: 'Instances the cloud cannot use',
        de: 'Instanzen, die die Cloud nicht nutzen kann',
        ru: 'Экземпляры, которые облако не может использовать',
        pt: 'Instâncias que a nuvem não pode usar',
        nl: 'Instanties die de cloud niet kan gebruiken',
        fr: 'Instances que le cloud ne peut pas utiliser',
        it: 'Istanze che il cloud non può usare',
        es: 'Instancias que la nube no puede usar',
        pl: 'Instancje, których chmura nie może używać',
        uk: 'Екземпляри, які хмара не може використовувати',
        'zh-cn': '云无法使用的实例',
    },
    notSelected: {
        en: 'No web instance is selected in the settings of the cloud adapter',
        de: 'In den Einstellungen des Cloud-Adapters ist keine Web-Instanz ausgewählt',
        ru: 'В настройках адаптера cloud не выбран экземпляр web',
        pt: 'Nenhuma instância web está selecionada nas configurações do adaptador cloud',
        nl: 'In de instellingen van de cloud-adapter is geen web-instantie geselecteerd',
        fr: "Aucune instance web n'est sélectionnée dans les paramètres de l'adaptateur cloud",
        it: "Nelle impostazioni dell'adattatore cloud non è selezionata alcuna istanza web",
        es: 'No hay ninguna instancia web seleccionada en la configuración del adaptador cloud',
        pl: 'W ustawieniach adaptera cloud nie wybrano instancji web',
        uk: 'У налаштуваннях адаптера cloud не вибрано екземпляр web',
        'zh-cn': 'cloud 适配器的设置中未选择 web 实例',
    },
    missing: {
        en: 'The cloud adapter forwards to %s, but this instance does not exist',
        de: 'Der Cloud-Adapter leitet an %s weiter, aber diese Instanz gibt es nicht',
        ru: 'Адаптер cloud перенаправляет на %s, но такого экземпляра нет',
        pt: 'O adaptador cloud encaminha para %s, mas esta instância não existe',
        nl: 'De cloud-adapter stuurt door naar %s, maar deze instantie bestaat niet',
        fr: "L'adaptateur cloud redirige vers %s, mais cette instance n'existe pas",
        it: "L'adattatore cloud inoltra a %s, ma questa istanza non esiste",
        es: 'El adaptador cloud reenvía a %s, pero esta instancia no existe',
        pl: 'Adapter cloud przekazuje do %s, ale ta instancja nie istnieje',
        uk: 'Адаптер cloud переспрямовує на %s, але такого екземпляра немає',
        'zh-cn': 'cloud 适配器转发到 %s，但该实例不存在',
    },
    auth: {
        en: 'The cloud adapter forwards to %s, but this instance requires a login. Create an extra instance without authentication for the cloud',
        de: 'Der Cloud-Adapter leitet an %s weiter, aber diese Instanz verlangt eine Anmeldung. Für die Cloud eine eigene Instanz ohne Authentifizierung anlegen',
        ru: 'Адаптер cloud перенаправляет на %s, но этот экземпляр требует входа. Создайте для облака отдельный экземпляр без аутентификации',
        pt: 'O adaptador cloud encaminha para %s, mas esta instância exige login. Crie uma instância extra sem autenticação para a nuvem',
        nl: 'De cloud-adapter stuurt door naar %s, maar deze instantie vereist een aanmelding. Maak voor de cloud een extra instantie zonder authenticatie',
        fr: "L'adaptateur cloud redirige vers %s, mais cette instance exige une connexion. Créez pour le cloud une instance supplémentaire sans authentification",
        it: "L'adattatore cloud inoltra a %s, ma questa istanza richiede l'accesso. Creare per il cloud un'istanza aggiuntiva senza autenticazione",
        es: 'El adaptador cloud reenvía a %s, pero esta instancia exige iniciar sesión. Cree una instancia adicional sin autenticación para la nube',
        pl: 'Adapter cloud przekazuje do %s, ale ta instancja wymaga logowania. Utwórz dla chmury dodatkową instancję bez uwierzytelniania',
        uk: 'Адаптер cloud переспрямовує на %s, але цей екземпляр вимагає входу. Створіть для хмари окремий екземпляр без автентифікації',
        'zh-cn': 'cloud 适配器转发到 %s，但该实例需要登录。请为云创建一个不需要身份验证的额外实例',
    },
    secure: {
        en: 'The cloud adapter forwards to %s, but this instance uses HTTPS. Create an extra instance without HTTPS for the cloud',
        de: 'Der Cloud-Adapter leitet an %s weiter, aber diese Instanz nutzt HTTPS. Für die Cloud eine eigene Instanz ohne HTTPS anlegen',
        ru: 'Адаптер cloud перенаправляет на %s, но этот экземпляр использует HTTPS. Создайте для облака отдельный экземпляр без HTTPS',
        pt: 'O adaptador cloud encaminha para %s, mas esta instância usa HTTPS. Crie uma instância extra sem HTTPS para a nuvem',
        nl: 'De cloud-adapter stuurt door naar %s, maar deze instantie gebruikt HTTPS. Maak voor de cloud een extra instantie zonder HTTPS',
        fr: "L'adaptateur cloud redirige vers %s, mais cette instance utilise HTTPS. Créez pour le cloud une instance supplémentaire sans HTTPS",
        it: "L'adattatore cloud inoltra a %s, ma questa istanza usa HTTPS. Creare per il cloud un'istanza aggiuntiva senza HTTPS",
        es: 'El adaptador cloud reenvía a %s, pero esta instancia usa HTTPS. Cree una instancia adicional sin HTTPS para la nube',
        pl: 'Adapter cloud przekazuje do %s, ale ta instancja używa HTTPS. Utwórz dla chmury dodatkową instancję bez HTTPS',
        uk: 'Адаптер cloud переспрямовує на %s, але цей екземпляр використовує HTTPS. Створіть для хмари окремий екземпляр без HTTPS',
        'zh-cn': 'cloud 适配器转发到 %s，但该实例使用 HTTPS。请为云创建一个不使用 HTTPS 的额外实例',
    },
    otherHost: {
        en: 'The cloud adapter forwards to %s, but this instance runs on another host (%o)',
        de: 'Der Cloud-Adapter leitet an %s weiter, aber diese Instanz läuft auf einem anderen Host (%o)',
        ru: 'Адаптер cloud перенаправляет на %s, но этот экземпляр работает на другом хосте (%o)',
        pt: 'O adaptador cloud encaminha para %s, mas esta instância roda em outro host (%o)',
        nl: 'De cloud-adapter stuurt door naar %s, maar deze instantie draait op een andere host (%o)',
        fr: "L'adaptateur cloud redirige vers %s, mais cette instance tourne sur un autre hôte (%o)",
        it: "L'adattatore cloud inoltra a %s, ma questa istanza gira su un altro host (%o)",
        es: 'El adaptador cloud reenvía a %s, pero esta instancia se ejecuta en otro host (%o)',
        pl: 'Adapter cloud przekazuje do %s, ale ta instancja działa na innym hoście (%o)',
        uk: 'Адаптер cloud переспрямовує на %s, але цей екземпляр працює на іншому хості (%o)',
        'zh-cn': 'cloud 适配器转发到 %s，但该实例运行在另一台主机（%o）上',
    },
    disabled: {
        en: 'The cloud adapter forwards to %s, but this instance is disabled',
        de: 'Der Cloud-Adapter leitet an %s weiter, aber diese Instanz ist deaktiviert',
        ru: 'Адаптер cloud перенаправляет на %s, но этот экземпляр отключён',
        pt: 'O adaptador cloud encaminha para %s, mas esta instância está desativada',
        nl: 'De cloud-adapter stuurt door naar %s, maar deze instantie is uitgeschakeld',
        fr: "L'adaptateur cloud redirige vers %s, mais cette instance est désactivée",
        it: "L'adattatore cloud inoltra a %s, ma questa istanza è disattivata",
        es: 'El adaptador cloud reenvía a %s, pero esta instancia está desactivada',
        pl: 'Adapter cloud przekazuje do %s, ale ta instancja jest wyłączona',
        uk: 'Адаптер cloud переспрямовує на %s, але цей екземпляр вимкнено',
        'zh-cn': 'cloud 适配器转发到 %s，但该实例已禁用',
    },
};

/**
 * A text in all languages with the values put in
 *
 * @param texts the text with `%s` and `%o`
 * @param s the value for `%s`
 * @param o the value for `%o`
 */
function fill(texts: Texts, s = '', o = ''): Texts {
    const result = {} as Texts;
    for (const lang of LANGUAGES) {
        result[lang] = texts[lang].replace('%s', () => s).replace('%o', () => o);
    }
    return result;
}

/**
 * What keeps the cloud from using an instance, the one to fix first: a new instance helps where enabling it does not
 *
 * @param target the instance
 * @param host the host of the cloud adapter
 */
function targetProblem(target: CloudTarget, host: string): TargetProblem | null {
    if (!target.instance) {
        // admin and lovelace are optional
        return target.name === 'web' ? 'notSelected' : null;
    }
    const { common, native } = target.obj || {};
    if (!common) {
        return 'missing';
    }
    if (native?.auth) {
        return 'auth';
    }
    if (native?.secure) {
        return 'secure';
    }
    if (common.host && host && common.host !== host) {
        return 'otherHost';
    }
    return common.enabled ? null : 'disabled';
}

/**
 * The findings of the adapter now
 *
 * @param input what the adapter knows
 */
export function healthFindings(input: HealthInput): HealthFinding[] {
    const findings: HealthFinding[] = [];
    if (input.loginRejected) {
        // the settings of the instance: admin links there without a link
        findings.push({
            check: 'loginRejected',
            severity: 'error',
            lens: 'config',
            title: TEXTS.loginRejectedTitle,
            message: fill(
                TEXTS.loginRejected,
                input.server,
                input.server === 'iobroker.pro' ? 'iobroker.net' : 'iobroker.pro',
            ),
        });
    }
    if (input.freeAccessEnds) {
        findings.push({
            check: 'freeAccessEnds',
            severity: 'warning',
            lens: 'config',
            title: TEXTS.freeAccessTitle,
            message: TEXTS.freeAccess,
            link: FREE_ACCESS_ANNOUNCEMENT,
        });
    }
    for (const target of input.targets) {
        const problem = targetProblem(target, input.host);
        if (!problem) {
            continue;
        }
        const instance = (target.instance || '').replace(/^system\.adapter\./, '');
        findings.push({
            check: 'targetInstanceUnavailable',
            severity: 'warning',
            lens: 'config',
            // without an instance it is about the cloud adapter itself
            subject: instance || undefined,
            title: TEXTS.targetTitle,
            message: fill(TEXTS[problem], instance, target.obj?.common?.host),
        });
    }
    return findings;
}
