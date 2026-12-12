/**
 * Language detection for messages (Translation, phase T2) — runs on this
 * computer, needs no pack, and never changes the message.
 *
 * Pipeline (TRANSLATION-BUILD-SPEC §5.3):
 *   1. Strip URLs, e-mail addresses, @mentions and digits — for the decision
 *      only; the stored text is never touched.
 *   2. Nothing letter-like left → uncertain / emoji_only (or no_text).
 *   3. Count letters by Unicode script. Kana → ja. Hangul → ko. Han → Chinese.
 *      Arabic script → ur / fa / ar by letters only those languages use.
 *      Cyrillic → uk / ru. Devanagari → hi. Thai → th.
 *   4. Chinese variant from Simplified-only and Traditional-only characters
 *      (a built-in list of common pairs). Only shared characters → the
 *      thread's majority variant (medium), else the extraction's majority
 *      (medium), else "Chinese, variant undetermined" (uncertain).
 *   5. Latin only: every word a pinyin syllable → uncertain / possible_pinyin;
 *      Vietnamese by its letters; otherwise common-word scoring for
 *      en / es / pt / fr / de / it / pl / tr / tl.
 *   6. Han + Latin words both above the thresholds → mixed, primary Chinese.
 *   7. Below the minimum length → uncertain / too_short.
 *
 * Uncertain messages are never given a language by the software; the
 * investigator sets one (per message or per thread).
 *
 * Thresholds are named constants. Approved Dec 2026 (thresholds below and
 * the extraction-majority fallback for shared-character Chinese).
 * UMD: window.ViperLangDetect in the renderer, module.exports in Node.
 */
(function (root) {
    'use strict';

    const VERSION = 'viper-langdetect-1';

    // ── thresholds (approved) ─────────────────────────────────────────
    const MIN_HAN = 2;               // '好' alone is too short
    const MIN_LETTERS_OTHER = 2;     // other scripts
    const MIN_LATIN_WORDS = 2;       // 'hola' alone is too short
    const MIN_LATIN_HITS = 2;        // common words needed to name a Latin-script language
    const MIXED_LATIN_WORDS = 2;     // Han + at least this many Latin words …
    const MIXED_LATIN_LETTERS = 6;   // … with at least this many Latin letters → mixed
    const MIN_VI_LETTERS = 2;        // Vietnamese-only letters needed
    const MIN_PINYIN_WORDS = 2;

    const NAMES = {
        'zh-Hans': 'Chinese (Simplified)', 'zh-Hant': 'Chinese (Traditional)', zh: 'Chinese (variant undetermined)',
        en: 'English', es: 'Spanish', ar: 'Arabic', vi: 'Vietnamese', ru: 'Russian', ko: 'Korean', ja: 'Japanese',
        pt: 'Portuguese', fr: 'French', fa: 'Persian (Farsi)', hi: 'Hindi', ur: 'Urdu', tl: 'Tagalog',
        uk: 'Ukrainian', tr: 'Turkish', th: 'Thai', de: 'German', it: 'Italian', pl: 'Polish',
        he: 'Hebrew', el: 'Greek', bn: 'Bengali', ta: 'Tamil', pa: 'Punjabi (Gurmukhi)', gu: 'Gujarati',
        hy: 'Armenian', ka: 'Georgian', km: 'Khmer', lo: 'Lao', my: 'Burmese', am: 'Amharic', si: 'Sinhala',
        te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', und: 'Language not determined',
    };

    const REASONS = {
        ok: 'detected',
        thread_majority: 'variant from the rest of the conversation',
        extraction_majority: 'variant from the rest of the extraction',
        mixed: 'more than one language in the message',
        no_text: 'no text',
        emoji_only: 'emoji only',
        too_short: 'too short to tell',
        possible_pinyin: 'possible pinyin (Chinese written in Latin letters)',
        variant_undetermined: 'Chinese, variant undetermined',
        not_determined: 'language not determined',
    };

    // Common Simplified ⇄ Traditional pairs whose Simplified form is not used
    // in Traditional writing and the other way round (ambiguous ones such as
    // 后/後, 里/裡, 只/隻, 着/著, 干/乾, 台/臺 are left out on purpose).
    const PAIRS = ('们們 这這 个個 来來 说說 时時 会會 对對 还還 没沒 过過 发發 现現 么麼 样樣 开開 关關 问問 题題 '
        + '学學 东東 车車 长長 见見 门門 马馬 鸟鳥 鱼魚 龙龍 书書 电電 话話 语語 认認 识識 让讓 请請 谢謝 钱錢 '
        + '银銀 买買 卖賣 给給 经經 级級 红紅 线線 网網 间間 闻聞 听聽 爱愛 国國 华華 万萬 与與 为為 从從 众眾 '
        + '优優 实實 宝寶 写寫 军軍 农農 几幾 饭飯 饮飲 馆館 业業 乐樂 丽麗 举舉 义義 乌烏 习習 乡鄉 亲親 体體 '
        + '传傳 伤傷 价價 号號 叶葉 吗嗎 图圖 团團 园園 圆圓 场場 坏壞 块塊 坚堅 处處 备備 复復 头頭 夹夾 夺奪 '
        + '奋奮 妈媽 孙孫 宁寧 宽寬 寻尋 导導 层層 岁歲 岛島 带帶 帮幫 广廣 庆慶 应應 张張 弹彈 归歸 当當 录錄 '
        + '彻徹 忆憶 忧憂 怀懷 态態 总總 恋戀 恶惡 悬懸 惊驚 惯慣 戏戲 战戰 扑撲 执執 扩擴 扫掃 扬揚 护護 报報 '
        + '担擔 拥擁 择擇 换換 据據 携攜 摄攝 数數 断斷 无無 旧舊 显顯 晓曉 术術 机機 杀殺 杂雜 权權 条條 极極 '
        + '构構 标標 树樹 桥橋 检檢 楼樓 欢歡 毕畢 气氣 汇匯 汉漢 汤湯 沟溝 泪淚 洁潔 浅淺 测測 济濟 浓濃 涨漲 '
        + '温溫 湾灣 满滿 滚滾 灯燈 灵靈 灾災 炼煉 点點 热熱 爷爺 牵牽 犹猶 状狀 独獨 猎獵 献獻 环環 画畫 畅暢 '
        + '疗療 痒癢 盖蓋 监監 盘盤 睁睜 码碼 础礎 确確 礼禮 离離 种種 积積 称稱 穷窮 窃竊 竞競 笔筆 简簡 粮糧 '
        + '紧緊 纪紀 约約 纸紙 练練 组組 细細 织織 终終 结結 绕繞 绘繪 络絡 绝絕 统統 继繼 续續 维維 综綜 绿綠 '
        + '编編 缘緣 罗羅 职職 联聯 聪聰 肃肅 胁脅 脑腦 脚腳 节節 艺藝 药藥 获獲 营營 蓝藍 虑慮 虽雖 补補 装裝 '
        + '规規 视視 览覽 觉覺 观觀 计計 订訂 讨討 训訓 记記 讲講 许許 论論 设設 访訪 证證 评評 诉訴 词詞 译譯 '
        + '试試 诗詩 诚誠 询詢 该該 详詳 误誤 读讀 课課 谁誰 调調 谈談 谋謀 贝貝 负負 贡貢 财財 责責 败敗 货貨 '
        + '质質 购購 贵貴 费費 贴貼 贸貿 资資 赏賞 赔賠 赛賽 赞贊 赢贏 赶趕 趋趨 跃躍 践踐 轮輪 软軟 轻輕 较較 '
        + '辅輔 辆輛 输輸 边邊 达達 迁遷 运運 进進 远遠 违違 连連 迟遲 适適 选選 递遞 遗遺 邮郵 邻鄰 郑鄭 释釋 '
        + '针針 钟鐘 钢鋼 钥鑰 铁鐵 铃鈴 链鏈 销銷 锁鎖 错錯 键鍵 镇鎮 镜鏡 闭閉 闯闖 闹鬧 队隊 阳陽 阴陰 阶階 '
        + '际際 陆陸 险險 随隨 隐隱 难難 雾霧 静靜 须須 顶頂 项項 顺順 顾顧 预預 领領 频頻 颜顏 风風 飞飛 饿餓 '
        + '驾駕 驶駛 验驗 骑騎 鸡雞 齐齊 齿齒 龟龜 双雙 变變 吓嚇 员員 响響 哑啞 喷噴 尝嘗 尔爾 尽盡 币幣 师師 '
        + '库庫 废廢 异異 弃棄 怜憐 恳懇 悦悅 惩懲 懒懶 扰擾 抢搶 挂掛 挡擋 挤擠 挥揮 损損 捡撿 搅攪 摆擺 敌敵 '
        + '昼晝 晒曬 暂暫 杨楊 枪槍 柜櫃 栏欄 梦夢 毁毀 洒灑 渐漸 渔漁 湿濕 滤濾 潜潛 灭滅 灿燦 烂爛 烟煙 烧燒 '
        + '狱獄 猫貓 疯瘋 盐鹽 矿礦 祸禍 稳穩 窝窩 笼籠 筑築 签簽 类類 绑綁 罚罰 肠腸 肤膚 肿腫 胜勝 胆膽 胶膠 '
        + '脏髒 舰艦 艰艱 荣榮 莲蓮 虾蝦 袜襪 誉譽 贯貫 赌賭 转轉 辞辭 辩辯 钓釣 钻鑽 锅鍋 闪閃 阵陣 陈陳 韩韓 '
        + '页頁 顿頓 颗顆 饱飽 饼餅 驱驅 骗騙 骂罵 鲜鮮 鸭鴨 麦麥 两兩 儿兒 动動 劳勞 医醫 单單 卫衛 厅廳 历歷 '
        + '压壓 厂廠 县縣 参參 启啟 务務 刚剛 则則 创創 办辦 劝勸 帐帳 庄莊 恼惱 惧懼 愿願 拨撥 拦攔 挣掙 摊攤 '
        + '撑撐 斩斬 晕暈 横橫 决決 况況 冻凍 净淨 凉涼 减減 凤鳳 击擊 刘劉 剧劇 劲勁 势勢 区區 协協 卢盧 却卻 '
        + '厉厲 唤喚 嘱囑 围圍 圣聖 垫墊 墙牆 壮壯 声聲 壳殼 奖獎 妇婦 娱娛 婴嬰 审審 宪憲 寿壽 将將 尘塵 届屆 '
        + '属屬 岂豈 岗崗 峡峽 帅帥 弥彌').split(/\s+/).filter(Boolean);
    const S_ONLY = new Set(PAIRS.map(p => Array.from(p)[0]));
    const T_ONLY = new Set(PAIRS.map(p => Array.from(p)[1]));

    // Pinyin syllables (tone marks and tone digits are removed before the check).
    const PINYIN = new Set(('a ai an ang ao ba bai ban bang bao bei ben beng bi bian biao bie bin bing bo bu '
        + 'ca cai can cang cao ce cen ceng cha chai chan chang chao che chen cheng chi chong chou chu chua chuai chuan chuang chui chun chuo '
        + 'ci cong cou cu cuan cui cun cuo da dai dan dang dao de dei den deng di dia dian diao die ding diu dong dou du duan dui dun duo '
        + 'e ei en eng er fa fan fang fei fen feng fo fou fu ga gai gan gang gao ge gei gen geng gong gou gu gua guai guan guang gui gun guo '
        + 'ha hai han hang hao he hei hen heng hong hou hu hua huai huan huang hui hun huo ji jia jian jiang jiao jie jin jing jiong jiu ju juan jue jun '
        + 'ka kai kan kang kao ke kei ken keng kong kou ku kua kuai kuan kuang kui kun kuo la lai lan lang lao le lei leng li lia lian liang liao lie lin ling liu lo long lou lu luan lun luo lv lve '
        + 'ma mai man mang mao me mei men meng mi mian miao mie min ming miu mo mou mu na nai nan nang nao ne nei nen neng ni nian niang niao nie nin ning niu nong nou nu nuan nuo nv nve '
        + 'o ou pa pai pan pang pao pei pen peng pi pian piao pie pin ping po pou pu qi qia qian qiang qiao qie qin qing qiong qiu qu quan que qun '
        + 'ran rang rao re ren reng ri rong rou ru rua ruan rui run ruo sa sai san sang sao se sen seng sha shai shan shang shao she shei shen sheng shi shou shu shua shuai shuan shuang shui shun shuo '
        + 'si song sou su suan sui sun suo ta tai tan tang tao te teng ti tian tiao tie ting tong tou tu tuan tui tun tuo wa wai wan wang wei wen weng wo wu '
        + 'xi xia xian xiang xiao xie xin xing xiong xiu xu xuan xue xun ya yan yang yao ye yi yin ying yo yong you yu yuan yue yun '
        + 'za zai zan zang zao ze zei zen zeng zha zhai zhan zhang zhao zhe zhei zhen zheng zhi zhong zhou zhu zhua zhuai zhuan zhuang zhui zhun zhuo zi zong zou zu zuan zui zun zuo').split(' '));

    const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
    const LATIN = {
        en: words("the and you to is it that of in for i me my we are be was have this with not but what so just do can will your ok okay yes hey hi lol thanks thank please know get got go going im i'm dont don't can't call send now when where why how there here they he she him her them our out about up been had has would could should let see good love time today tomorrow tonight u ur yeah gonna wanna am at on if all like want need come back home work sorry sure think right one some did does were really"),
        es: words('el la los las de que y en un una es por para con no se lo le me mi te tu su al del como pero más mas muy ya yo está esta estoy eso esto hola qué bien gracias porque cuando dónde donde hay tengo tienes vamos sí nos ahora mañana hoy bueno también'),
        pt: words('o a os as de que e em um uma é não nao com para por do da dos das no na eu você voce vc meu minha seu sua mas mais muito já tá está estou isso isto obrigado obrigada oi olá tudo bem quando onde tem tenho vamos agora amanhã hoje também'),
        fr: words("le la les de des du et est en un une que qui je tu il elle nous vous ils pas ne ce cette pour avec sur dans mais ou où oui non très bien merci bonjour salut c'est j'ai suis sont fait faire aussi demain aujourd'hui quoi comment"),
        de: words('der die das und ist nicht ich du er sie es wir ihr ein eine zu mit auf für den dem des von bin bist sind war hast habe haben aber oder auch noch schon ja nein danke bitte heute morgen gut wie was wo wann warum doch mal'),
        it: words('il lo la i gli le di che e è non un una per con mi ti si ma sono sei ho hai ha anche come cosa dove quando perché perche ciao grazie bene oggi domani questo questa molto già sì'),
        pl: words('i w nie się na to że z do jest jak co ale tak ja ty mi mnie jestem jesteś czy już dla po od ten ta są było będzie dzięki dziękuję cześć czesc dobrze jutro dzisiaj gdzie kiedy'),
        tr: words('ve bir bu da de ne için ben sen o biz siz mi mı mu mü değil var yok ama çok daha gibi ile şey evet hayır tamam merhaba teşekkürler nasıl neden nerede yarın bugün iyi'),
        tl: words('ang ng mga sa na ko mo ako ikaw ka siya kami tayo sila hindi po opo ba yung lang naman kasi pero at ito iyan dito diyan saan kailan bakit salamat oo wala may meron ano sige bukas ngayon'),
    };
    // Letters only one of these languages uses (bonus, up to 2 per language).
    const LATIN_MARKS = { es: /[ñ¿¡]/g, pt: /[ãõ]/g, de: /[ßä]/g, tr: /[ğşıİ]/g, pl: /[łąęśźżćń]/g, fr: /[èùœ]/g };
    const VI_LETTERS = /[đơưăạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/gi;

    // Other scripts: named so the count is honest; most have no pack.
    const OTHER_SCRIPTS = [
        ['Hebrew', 'he'], ['Greek', 'el'], ['Bengali', 'bn'], ['Tamil', 'ta'], ['Gurmukhi', 'pa'], ['Gujarati', 'gu'],
        ['Armenian', 'hy'], ['Georgian', 'ka'], ['Khmer', 'km'], ['Lao', 'lo'], ['Myanmar', 'my'], ['Ethiopic', 'am'],
        ['Sinhala', 'si'], ['Telugu', 'te'], ['Kannada', 'kn'], ['Malayalam', 'ml'],
    ].map(([s, l]) => [new RegExp('\\p{Script=' + s + '}', 'gu'), l]);

    const RX = {
        url: /\b(?:https?:\/\/|www\.)\S+/gi,
        email: /\S+@\S+\.\S+/g,
        mention: /@[\w.]+/g,
        digits: /\p{N}+/gu,
        letter: /\p{L}/u,
        pict: /\p{Extended_Pictographic}/u,
        han: /\p{Script=Han}/gu,
        kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/gu,
        hangul: /\p{Script=Hangul}/gu,
        latin: /\p{Script=Latin}/gu,
        arabic: /\p{Script=Arabic}/gu,
        cyr: /\p{Script=Cyrillic}/gu,
        deva: /\p{Script=Devanagari}/gu,
        thai: /\p{Script=Thai}/gu,
        latinWord: /[\p{Script=Latin}'’]+/gu,
        ur: /[\u0679\u0688\u0691\u06BA\u06BE\u06C1\u06D2\u06D3]/,
        fa: /[\u067E\u0686\u0698\u06AF\u06A9\u06CC]/,
        uk: /[іїєґІЇЄҐ]/,
        ru: /[ыэъёЫЭЪЁ]/,
    };

    const count = (s, rx) => { const m = s.match(rx); return m ? m.length : 0; };
    const R = (lang, conf, reason, extra) => Object.assign({ lang, conf, reason: reason || 'ok' }, extra || {});

    function stripForDecision(text) {
        return String(text == null ? '' : text)
            .replace(RX.url, ' ').replace(RX.email, ' ').replace(RX.mention, ' ').replace(RX.digits, ' ');
    }

    function deaccent(w) { return w.normalize('NFD').replace(/\p{M}/gu, '').replace(/ü/g, 'v'); }

    /** Can this word be split into pinyin syllables? (tone marks/digits ignored) */
    function isPinyinWord(w) {
        const s = deaccent(w.toLowerCase()).replace(/[1-5]/g, '').replace(/[’']/g, '');
        if (!s || !/^[a-z]+$/.test(s)) return false;
        const ok = new Array(s.length + 1).fill(false);
        ok[0] = true;
        for (let i = 1; i <= s.length; i++) {
            for (let j = Math.max(0, i - 6); j < i && !ok[i]; j++) if (ok[j] && PINYIN.has(s.slice(j, i))) ok[i] = true;
        }
        return ok[s.length];
    }

    function latinScores(lower, ws) {
        const sc = {};
        for (const lang of Object.keys(LATIN)) {
            let n = 0;
            for (const w of ws) if (LATIN[lang].has(w)) n++;
            if (LATIN_MARKS[lang]) n += Math.min(2, count(lower, LATIN_MARKS[lang]));
            sc[lang] = n;
        }
        return sc;
    }

    function detectLatin(clean, latinLetters) {
        const lower = clean.toLowerCase();
        const vi = count(lower, VI_LETTERS);
        const ws = (lower.match(RX.latinWord) || []).map(w => w.replace(/’/g, "'"));
        if (vi >= MIN_VI_LETTERS && ws.length >= MIN_LATIN_WORDS) return R('vi', vi >= 4 ? 'high' : 'medium');
        const sc = latinScores(lower, ws);
        const ranked = Object.keys(sc).sort((a, b) => sc[b] - sc[a]);
        const best = ranked[0], second = ranked[1];
        if (ws.length >= MIN_PINYIN_WORDS && sc[best] < MIN_LATIN_HITS && ws.every(isPinyinWord)) return R('und', 'uncertain', 'possible_pinyin');
        if (ws.length < MIN_LATIN_WORDS) return R('und', 'uncertain', 'too_short');
        if (sc[best] >= MIN_LATIN_HITS && sc[best] > sc[second]) {
            return R(best, sc[best] >= 3 && sc[best] >= 2 * sc[second] ? 'high' : 'medium');
        }
        return R('und', 'uncertain', ws.length < 3 && latinLetters < 12 ? 'too_short' : 'not_determined');
    }

    function zhVariant(clean) {
        let s = 0, t = 0;
        for (const ch of clean) { if (S_ONLY.has(ch)) s++; else if (T_ONLY.has(ch)) t++; }
        if (s && !t) return { lang: 'zh-Hans', conf: 'high' };
        if (t && !s) return { lang: 'zh-Hant', conf: 'high' };
        if (s && t) return { lang: s >= t ? 'zh-Hans' : 'zh-Hant', conf: 'medium' };
        return { lang: 'zh', conf: 'pending' };   // shared characters only — resolved per thread
    }

    /**
     * Detect one message. Returns { lang, conf: high|medium|uncertain|pending, reason, mixed? }.
     * 'pending' means Chinese with shared characters only: detectAll() settles the variant.
     */
    function detect(text) {
        const raw = String(text == null ? '' : text);
        const clean = stripForDecision(raw);
        if (!RX.letter.test(clean)) return R('und', 'uncertain', RX.pict.test(raw) ? 'emoji_only' : 'no_text');
        const n = {
            han: count(clean, RX.han), kana: count(clean, RX.kana), hangul: count(clean, RX.hangul),
            latin: count(clean, RX.latin), arabic: count(clean, RX.arabic), cyr: count(clean, RX.cyr),
            deva: count(clean, RX.deva), thai: count(clean, RX.thai),
        };
        const latinWords = (clean.match(RX.latinWord) || []).length;
        const mixedLatin = latinWords >= MIXED_LATIN_WORDS && n.latin >= MIXED_LATIN_LETTERS;

        if (n.kana) return n.kana + n.han >= MIN_HAN ? R('ja', 'high', mixedLatin ? 'mixed' : 'ok', mixedLatin ? { mixed: true } : null) : R('und', 'uncertain', 'too_short');
        if (n.hangul && n.hangul >= n.han) return n.hangul >= MIN_HAN ? R('ko', 'high', mixedLatin ? 'mixed' : 'ok', mixedLatin ? { mixed: true } : null) : R('und', 'uncertain', 'too_short');
        if (n.han) {
            // One Han character inside a Latin-script message: decide on the Latin words.
            if (n.han < MIN_HAN) return mixedLatin ? detectLatin(clean, n.latin) : R('und', 'uncertain', 'too_short');
            const v = zhVariant(clean);
            if (mixedLatin) return R(v.lang, v.conf === 'pending' ? 'pending' : 'medium', 'mixed', { mixed: true });
            return R(v.lang, v.conf, 'ok');
        }
        const scripts = [['arabic', n.arabic], ['cyr', n.cyr], ['deva', n.deva], ['thai', n.thai], ['latin', n.latin]];
        for (const [rx, lang] of OTHER_SCRIPTS) { const c = count(clean, rx); if (c) scripts.push([lang, c]); }
        scripts.sort((a, b) => b[1] - a[1]);
        const [top, c] = scripts[0];
        if (!c) return R('und', 'uncertain', 'not_determined');
        const mix = top !== 'latin' && mixedLatin ? { mixed: true } : null;
        const reason = mix ? 'mixed' : 'ok';
        if (top === 'latin') return detectLatin(clean, n.latin);
        if (c < MIN_LETTERS_OTHER) return R('und', 'uncertain', 'too_short');
        const conf = mix ? 'medium' : 'high';
        if (top === 'arabic') {
            if (RX.ur.test(clean)) return R('ur', conf, reason, mix);
            if (RX.fa.test(clean)) return R('fa', conf, reason, mix);
            return R('ar', c >= 6 ? conf : 'medium', reason, mix);
        }
        if (top === 'cyr') {
            if (RX.uk.test(clean) && !RX.ru.test(clean)) return R('uk', conf, reason, mix);
            return R('ru', RX.ru.test(clean) ? conf : 'medium', reason, mix);
        }
        if (top === 'deva') return R('hi', conf, reason, mix);
        if (top === 'thai') return R('th', conf, reason, mix);
        return R(top, conf, reason, mix);
    }

    /**
     * Detect a list of messages: items [{ id, thread, text }] → Map id → result.
     * Chinese with shared characters only takes the thread's majority variant
     * (medium), else the extraction's majority (medium), else stays
     * uncertain / variant_undetermined.
     */
    function detectAll(items) {
        const out = new Map();
        const tally = new Map();   // thread -> { 'zh-Hans': n, 'zh-Hant': n }
        const all = { 'zh-Hans': 0, 'zh-Hant': 0 };
        const pend = [];
        for (const it of items || []) {
            const d = detect(it.text);
            d.v = VERSION;
            out.set(it.id, d);
            if (d.lang === 'zh-Hans' || d.lang === 'zh-Hant') {
                const t = tally.get(it.thread) || { 'zh-Hans': 0, 'zh-Hant': 0 };
                t[d.lang]++; all[d.lang]++;
                tally.set(it.thread, t);
            } else if (d.conf === 'pending') pend.push(it);
        }
        const major = (t) => (t && t['zh-Hans'] !== t['zh-Hant'] ? (t['zh-Hans'] > t['zh-Hant'] ? 'zh-Hans' : 'zh-Hant') : null);
        const extMajor = major(all);
        for (const it of pend) {
            const d = out.get(it.id);
            const tm = major(tally.get(it.thread));
            if (tm) Object.assign(d, { lang: tm, conf: 'medium', reason: d.mixed ? 'mixed' : 'thread_majority' });
            else if (extMajor) Object.assign(d, { lang: extMajor, conf: 'medium', reason: d.mixed ? 'mixed' : 'extraction_majority' });
            else Object.assign(d, { lang: 'zh', conf: 'uncertain', reason: 'variant_undetermined' });
        }
        return out;
    }

    /**
     * Summary for the suggestion: counts computed from the detections.
     * items [{ id, thread }], dets Map id → result.
     */
    function summarize(items, dets) {
        const langs = new Map();
        const uncertain = {};
        const threadLangs = new Map();
        let total = 0, mixedMsgs = 0;
        for (const it of items || []) {
            const d = dets.get(it.id);
            if (!d) continue;
            total++;
            if (d.mixed) mixedMsgs++;
            if (d.conf === 'uncertain') { uncertain[d.reason] = (uncertain[d.reason] || 0) + 1; continue; }
            let L = langs.get(d.lang);
            if (!L) { L = { lang: d.lang, name: NAMES[d.lang] || d.lang, messages: 0, high: 0, medium: 0, threads: new Set() }; langs.set(d.lang, L); }
            L.messages++;
            if (d.conf === 'high') L.high++; else L.medium++;
            L.threads.add(it.thread);
            let s = threadLangs.get(it.thread);
            if (!s) { s = new Set(); threadLangs.set(it.thread, s); }
            s.add(d.lang);
        }
        let mixedThreads = 0;
        for (const s of threadLangs.values()) if (s.size > 1) mixedThreads++;
        const list = Array.from(langs.values()).map(L => Object.assign({}, L, { threads: L.threads.size }))
            .sort((a, b) => b.messages - a.messages);
        const uncertainTotal = Object.values(uncertain).reduce((a, b) => a + b, 0);
        const suggested = list.find(L => L.lang !== 'en') || null;
        return { total, languages: list, uncertain, uncertainTotal, mixedThreads, mixedMessages: mixedMsgs, suggested, version: VERSION };
    }

    /** Thread → { lang: messages } with only high/medium detections. */
    function threadLanguages(items, dets) {
        const m = new Map();
        for (const it of items || []) {
            const d = dets.get(it.id);
            if (!d || d.conf === 'uncertain') continue;
            const t = m.get(it.thread) || {};
            t[d.lang] = (t[d.lang] || 0) + 1;
            m.set(it.thread, t);
        }
        return m;
    }

    const name = (lang) => NAMES[lang] || lang;
    const reasonText = (r) => REASONS[r] || r;

    const api = {
        VERSION, NAMES, REASONS, detect, detectAll, summarize, threadLanguages, name, reasonText, isPinyinWord,
        _sets: { S_ONLY, T_ONLY, PAIRS },
        THRESHOLDS: { MIN_HAN, MIN_LETTERS_OTHER, MIN_LATIN_WORDS, MIN_LATIN_HITS, MIXED_LATIN_WORDS, MIXED_LATIN_LETTERS, MIN_VI_LETTERS, MIN_PINYIN_WORDS },
    };
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.ViperLangDetect = api;
}(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null)));
