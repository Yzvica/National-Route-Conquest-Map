/** [経度, 緯度] */
export type LonLat = [number, number];

/**
 * 区間の種別。1区間が複数持つことがある(例: バイパス かつ 重複)。
 * main〜old は国道(old は国道指定を外れた旧ルート)、expressway〜toll は高速道路、major・general は都道府県道のデータで使う
 */
export type Category =
  | "main"
  | "bypass"
  | "dotted"
  | "old"
  | "ferry"
  | "expressway"
  | "urban"
  | "motorroad"
  | "toll"
  | "major"
  | "general"
  | "overlap";

export const CATEGORY_LABELS: Record<Category, string> = {
  main: "現道",
  bypass: "バイパス",
  dotted: "点線国道",
  old: "旧道",
  ferry: "海上区間",
  expressway: "高速自動車国道",
  urban: "都市高速",
  motorroad: "自動車専用道路",
  toll: "有料道路",
  major: "主要地方道",
  general: "一般都道府県道",
  overlap: "重複区間",
};

/** どの道路のデータか */
export type DatasetKind = "kokudo" | "expressway" | "prefroad";

export const DATASET_LABELS: Record<DatasetKind, string> = { kokudo: "国道", expressway: "高速道路", prefroad: "都道府県道" };

/** 判定の最小単位。OSM の way を約200mごとに切ったもの */
export interface Segment {
  /** "w<wayId>-<index>"(都道府県道は "p<wayId>-<index>")。データを作り直しても way が変わらなければ同じ ID */
  id: string;
  /** この区間が属する国道番号(重複区間なら複数)。高速道路は名前、都道府県道は "13-413" のような「都道府県コード-番号」 */
  routes: string[];
  cats: Category[];
  /** トンネル内なら、そのトンネル(way)の ID */
  tunnel?: string;
  /** メートル */
  len: number;
  /**
   * 上下線が別の道になっている道路で、反対車線の区間の ID。
   * どちらかを走れば制覇とし、距離は上下線で半分ずつ数える
   */
  pair?: string;
  /**
   * 反対車線が見つからない一方通行の区間(点の並びの向きにだけ進める)。ナビが逆走しないように使う。
   * 上下線の組(pair)の区間には付けない。古いデータにはない
   */
  oneway?: boolean;
  /** 普通車が有料の道(OSM の toll=yes)。ナビは「高速も使う」以外で避ける。国道・都道府県道のデータにだけあり、古いデータにはない */
  toll?: boolean;
  /** 点線国道の区間の OSM の highway の値(path, track など。ないときは "none")。古いデータにはない */
  hw?: string;
  /**
   * 旧道の区間の OSM での名前(「旧国道1号」「○○旧道」など)。都道府県道では区間の通称(「三宿通り」など)。
   * 名前のない区間や、ほかの種別にはない
   */
  name?: string;
  /** 旧道のうち、旧道のリレーションから作ったものは "rel"(データを作るときだけ使う) */
  src?: "rel";
  /** 区間がある都道府県のコード(1〜47)。scripts/add_prefectures.py で付ける。古いデータにはない */
  pref?: number;
  /**
   * 都道府県の境をまたぐ区間だけにある、都道府県ごとの割合 [[コード, 割合], ...](割合の合計は1)。
   * 県別の距離はこの割合で分ける。古いデータにはない
   */
  prefs?: [number, number][];
  /**
   * 道(way)の終わりの交差点の手前の車線(OSM の turn:lanes)。点の並びの向きに進むとき。道の最後の区間にだけある。
   * 左の車線から「|」で区切り、1つの車線の向きは「;」で区切る(例 "left|through|through;right")。
   * scripts/add_junctions.py で付ける。タグのない道・古いデータにはない
   */
  tl?: string;
  /** tl の、点の並びと逆向きに進むとき(道の最初の区間にだけある) */
  tlb?: string;
  coords: LonLat[];
}

export interface Tunnel {
  id: string;
  /** 両端の坑口 */
  a: LonLat;
  b: LonLat;
  len: number;
}

export interface RouteData {
  version: number;
  /** 省略時は国道 */
  kind?: DatasetKind;
  generatedAt: string;
  routes: Record<string, { name: string }>;
  segments: Segment[];
  tunnels: Tunnel[];
  /**
   * 高速道路のデータだけにある、IC のランプ(進む向きの線)。in は下の道から本線へ、out は本線から下の道へ。
   * 走ったログが高速道路の上か下の道かを決める手がかりにする(src/layers.ts)。古いデータにはない
   */
  ramps?: Ramp[];
  /** 高速道路のデータだけにある、高速道路に出入りできる場所(ランプが本線につながる点と、本線の端)。古いデータにはない */
  access?: LonLat[];
  /**
   * 高速道路のデータだけにある、路線に数えない本線の線(「〜インター線」などの名前のもの、短い切れ端)。
   * 高速道路の上か下の道かを決めるときは、ここも高速道路の本線とみなす。古いデータにはない
   */
  uncounted?: LonLat[][];
  /** 高速道路のデータだけにある、JCT のランプ(本線どうしをつなぐもの)の線。ここも「近くの高速道路」とみなす。古いデータにはない */
  jct?: LonLat[][];
  /**
   * 国道・都道府県道のデータで、道が交わる所(交差点)の点を区間に残してあれば 1(scripts/add_junctions.py)。
   * このときナビは、点を共有している所とランプ(links)でだけ別の道に曲がる。古いデータにはない
   */
  topology?: number;
  /** ランプでつながる所 [出る点の経度, 緯度, 入る点の経度, 緯度, 長さ m, (途中の点の経度, 緯度)…](topology のデータだけ) */
  links?: number[][];
  /** 道が折れていて、データに無い道(市道など)と交わる交差点 [経度, 緯度, 無い道がまっすぐ続く向き(方位の度)…](topology のデータだけ。古いデータには無い) */
  bends?: number[][];
}

export interface Ramp {
  c: LonLat[];
  k: "in" | "out";
}

/** 都道府県道の一覧(prefroads/index.json)。都道府県ごとのファイルは prefroads/01.json 〜 47.json */
export interface PrefRoadIndex {
  version: number;
  generatedAt: string;
  /** cells の格子の大きさ(度) */
  cell: number;
  prefs: {
    [code: string]: {
      name: string;
      routes: number;
      km: number;
      bytes: number;
      /** その都道府県の都道府県道が通る格子(経度の番号 * 1000 + 緯度の番号) */
      cells: number[];
    };
  };
}

export interface TrackPoint {
  lat: number;
  lon: number;
  /** UNIX ミリ秒。ログに時刻がなければ undefined */
  time?: number;
  /** 高度(m)。iPhone の走行ロガーの旅の記録だけ */
  alt?: number;
  /** GPS の速さ(m/s)。iPhone の走行ロガーの旅の記録だけ */
  speed?: number;
}

/** 区間ID → 走行済み割合(0〜1) */
export type Coverage = Map<string, number>;
