package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"html"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/JamesAC42/nasfaqv2/holonews/internal/talents"
	"github.com/JamesAC42/nasfaqv2/holonews/internal/thumbs"
	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/joho/godotenv"
	"github.com/redis/go-redis/v9"
)

const (
	redisItemsKey        = "nasfaq_holonews:items"
	redisHeadlineHashKey = "nasfaq_holonews:headline_hashes"
	redisMetaKey         = "nasfaq_holonews:meta"
	redisThreadKey       = "nasfaq_holonews:active_thread"
	defaultSectionHeader = "holopro"
	hololiveSectionKey   = "hololive"
	defaultThumbnailCDN  = "https://images.nasfaq.biz"
)

const memberNewsSchemaSQL = `
CREATE SCHEMA IF NOT EXISTS info;

CREATE TABLE IF NOT EXISTS info.member_news (
  id BIGSERIAL PRIMARY KEY,
  headline TEXT NOT NULL,
  thumbnail_url TEXT NULL,
  date DATE NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS member_news_headline_date_uidx
  ON info.member_news (headline, date);

CREATE INDEX IF NOT EXISTS member_news_headline_normalized_idx
  ON info.member_news (lower(regexp_replace(btrim(headline), '[[:space:]]+', ' ', 'g')));

CREATE INDEX IF NOT EXISTS member_news_date_desc_idx
  ON info.member_news (date DESC, id DESC);

CREATE TABLE IF NOT EXISTS info.member_news_channels (
  news_id BIGINT NOT NULL REFERENCES info.member_news(id) ON DELETE CASCADE,
  youtube_channel_id TEXT NOT NULL REFERENCES yt.youtube_channels(youtube_channel_id) ON DELETE CASCADE,
  PRIMARY KEY (news_id, youtube_channel_id)
);

CREATE INDEX IF NOT EXISTS member_news_channels_channel_idx
  ON info.member_news_channels (youtube_channel_id, news_id DESC);

-- Set when an admin takes the thumbnail off (api/src/services/holonewsThumbnails.js): no new one is drawn.
ALTER TABLE info.member_news ADD COLUMN IF NOT EXISTS thumbnail_removed_at TIMESTAMPTZ NULL;
`

type Config struct {
	DatabaseURL             string
	RedisURL                string
	RedisPassword           string
	GeminiAPIKey            string
	GeminiTextModel         string
	GeminiImageModel        string
	AWSAccessKeyID          string
	AWSSecretAccessKey      string
	AWSRegion               string
	AWSBucket               string
	Board                   string
	PollInterval            time.Duration
	RequestTimeout          time.Duration
	GeminiTimeout           time.Duration
	SectionSearchPosts      int
	TopNewsCount            int
	ReferenceImagesS3Prefix string
	ReferenceImagesBaseURL  string
	ThumbnailS3Prefix       string
	ThumbnailCDNBaseURL     string
}

type catalogPage struct {
	Page    int             `json:"page"`
	Threads []catalogThread `json:"threads"`
}

type catalogThread struct {
	No  int64  `json:"no"`
	Sub string `json:"sub"`
	Com string `json:"com"`
}

type threadResponse struct {
	Posts []post `json:"posts"`
}

type post struct {
	No    int64  `json:"no"`
	Resto int64  `json:"resto"`
	Sub   string `json:"sub"`
	Com   string `json:"com"`
	Time  int64  `json:"time"`
	Name  string `json:"name"`
}

type storedHeadline struct {
	Headline       string   `json:"headline"`
	Characters     []string `json:"characters,omitempty"`
	Rank           *int     `json:"rank,omitempty"`
	ThumbnailS3Key *string  `json:"thumbnail_s3_key,omitempty"`
}

type storedPayload struct {
	ThreadID   int64            `json:"thread_id"`
	SourcePost int64            `json:"source_post"`
	UpdatedAt  string           `json:"updated_at"`
	Items      []storedHeadline `json:"items"`
}

type rankedHeadline struct {
	Rank     int    `json:"rank"`
	Headline string `json:"headline"`
}

type promptResult struct {
	ImagePrompt string `json:"image_prompt"`
	// Skip: the headline names no talent and has nothing clear to picture.
	Skip bool `json:"skip"`
}

type geminiResponse struct {
	Candidates []struct {
		Content struct {
			Parts []struct {
				Text       string `json:"text,omitempty"`
				InlineData *struct {
					MIMEType string `json:"mimeType"`
					Data     string `json:"data"`
				} `json:"inlineData,omitempty"`
			} `json:"parts"`
		} `json:"content"`
	} `json:"candidates"`
}

type headlineExtraction struct {
	PostID     int64
	SectionKey string
	Headlines  []string
}

func main() {
	loadEnv()
	cfg := mustLoadConfig()

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	rdb, err := newRedisClient(cfg.RedisURL, cfg.RedisPassword)
	if err != nil {
		log.Fatalf("redis: %v", err)
	}
	defer func() { _ = rdb.Close() }()

	pool, err := newDBPool(ctx, cfg.DatabaseURL)
	if err != nil {
		log.Fatalf("postgres: %v", err)
	}
	defer pool.Close()
	if err := applyMemberNewsSchema(ctx, pool); err != nil {
		log.Fatalf("postgres schema: %v", err)
	}

	s3Client, err := newS3Client(ctx, cfg)
	if err != nil {
		log.Fatalf("s3: %v", err)
	}

	fetchClient := &http.Client{Timeout: cfg.RequestTimeout}
	geminiClient := &http.Client{Timeout: cfg.GeminiTimeout}

	resetAll := flag.Bool("reset-all", false, "Clear stored holonews state in Redis")
	skipThumbnailGeneration := flag.Bool("skip-thumbnail-generation", false, "Reuse existing thumbnails for matching headlines and skip new thumbnail generation")
	flag.Parse()
	if *resetAll {
		if err := resetRedisState(ctx, rdb); err != nil {
			log.Fatalf("reset: %v", err)
		}
		log.Printf("reset: completed")
		return
	}

	if err := backfillRedisNewsToDB(ctx, pool, rdb, cfg); err != nil {
		log.Fatalf("startup redis backfill: %v", err)
	}

	run := func() {
		if err := scrapeOnce(ctx, fetchClient, geminiClient, s3Client, pool, rdb, cfg, *skipThumbnailGeneration); err != nil {
			log.Printf("scrape: %v", err)
		}
	}

	log.Printf("holonews: running immediately")
	run()

	ticker := time.NewTicker(cfg.PollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			log.Printf("shutdown: %v", ctx.Err())
			return
		case <-ticker.C:
			run()
		}
	}
}

func loadEnv() {
	if envFile := os.Getenv("ENV_FILE"); envFile != "" {
		if err := godotenv.Overload(envFile); err != nil {
			log.Printf("env: failed to load ENV_FILE=%q: %v", envFile, err)
		} else {
			log.Printf("env: loaded %s", envFile)
		}
		return
	}

	if err := godotenv.Load(); err == nil {
		log.Printf("env: loaded .env")
	}
}

func mustLoadConfig() Config {
	getEnv := func(key, fallback string) string {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
		return fallback
	}

	cfg := Config{
		DatabaseURL:             getEnv("DATABASE_URL", ""),
		RedisURL:                getEnv("REDIS_URL", ""),
		RedisPassword:           getEnv("REDIS_PASSWORD", ""),
		GeminiAPIKey:            getEnv("GEMINI_API_KEY", ""),
		GeminiTextModel:         getEnv("GEMINI_TEXT_MODEL", "gemini-3-flash-preview"),
		GeminiImageModel:        getEnv("GEMINI_IMAGE_MODEL", "gemini-3.1-flash-image-preview"),
		AWSAccessKeyID:          getEnv("AWS_ACCESS_KEY_ID", ""),
		AWSSecretAccessKey:      getEnv("AWS_SECRET_ACCESS_KEY", ""),
		AWSRegion:               getEnv("AWS_REGION", ""),
		AWSBucket:               getEnv("AWS_SW_BUCKET", ""),
		Board:                   getEnv("FOURCHAN_BOARD", "vt"),
		PollInterval:            time.Duration(parseEnvInt("POLL_INTERVAL_SECONDS", 600)) * time.Second,
		RequestTimeout:          time.Duration(parseEnvInt("REQUEST_TIMEOUT_SECONDS", 20)) * time.Second,
		GeminiTimeout:           time.Duration(parseEnvInt("GEMINI_TIMEOUT_SECONDS", 90)) * time.Second,
		SectionSearchPosts:      parseEnvInt("SECTION_SEARCH_POSTS", 50),
		TopNewsCount:            parseEnvInt("TOP_NEWS_COUNT", 3),
		ReferenceImagesS3Prefix: strings.Trim(getEnv("REFERENCE_IMAGES_S3_PREFIX", "reference-images"), "/"),
		ReferenceImagesBaseURL:  strings.TrimRight(getEnv("REFERENCE_IMAGES_BASE_URL", "https://images.nasfaq.biz/reference-images"), "/"),
		ThumbnailS3Prefix:       strings.Trim(getEnv("THUMBNAIL_S3_PREFIX", "thumbnails"), "/"),
		ThumbnailCDNBaseURL:     strings.TrimRight(getEnv("THUMBNAIL_CDN_BASE_URL", defaultThumbnailCDN), "/"),
	}

	if cfg.SectionSearchPosts < 1 {
		cfg.SectionSearchPosts = 50
	}
	if cfg.TopNewsCount < 1 {
		cfg.TopNewsCount = 3
	}

	var missing []string
	for key, value := range map[string]string{
		"DATABASE_URL":          cfg.DatabaseURL,
		"REDIS_URL":             cfg.RedisURL,
		"GEMINI_API_KEY":        cfg.GeminiAPIKey,
		"AWS_ACCESS_KEY_ID":     cfg.AWSAccessKeyID,
		"AWS_SECRET_ACCESS_KEY": cfg.AWSSecretAccessKey,
		"AWS_REGION":            cfg.AWSRegion,
		"AWS_SW_BUCKET":         cfg.AWSBucket,
	} {
		if value == "" {
			missing = append(missing, key)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		log.Fatalf("missing required env vars: %s", strings.Join(missing, ", "))
	}

	return cfg
}

func parseEnvInt(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	out, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return out
}

func newRedisClient(redisURL, redisPassword string) (*redis.Client, error) {
	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		return nil, fmt.Errorf("parse REDIS_URL: %w", err)
	}
	if redisPassword != "" {
		opt.Password = redisPassword
	}

	client := redis.NewClient(opt)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil {
		return nil, err
	}
	return client, nil
}

func newDBPool(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, fmt.Errorf("parse DATABASE_URL: %w", err)
	}
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	return pgxpool.NewWithConfig(ctx, cfg)
}

func applyMemberNewsSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if _, err := pool.Exec(ctx, memberNewsSchemaSQL); err != nil {
		return fmt.Errorf("apply member_news schema: %w", err)
	}
	return nil
}

func newS3Client(ctx context.Context, cfg Config) (*s3.Client, error) {
	awsCfg, err := awsconfig.LoadDefaultConfig(
		ctx,
		awsconfig.WithRegion(cfg.AWSRegion),
		awsconfig.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
			cfg.AWSAccessKeyID,
			cfg.AWSSecretAccessKey,
			"",
		)),
	)
	if err != nil {
		return nil, err
	}
	return s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.UsePathStyle = false
	}), nil
}

func scrapeOnce(ctx context.Context, fetchClient, geminiClient *http.Client, s3Client *s3.Client, pool *pgxpool.Pool, rdb *redis.Client, cfg Config, skipThumbnailGeneration bool) error {
	threadID, err := findNewsThread(ctx, fetchClient, rdb, cfg.Board)
	if err != nil {
		return err
	}
	if threadID == 0 {
		log.Printf("holonews: no active /news/ thread found on /%s/", cfg.Board)
		return nil
	}

	posts, err := fetchThread(ctx, fetchClient, cfg.Board, threadID)
	if err != nil {
		return fmt.Errorf("fetch thread %d: %w", threadID, err)
	}
	log.Printf("holonews: fetched thread %d with %d posts", threadID, len(posts))

	extraction, err := extractHeadlines(posts, cfg.SectionSearchPosts)
	if err != nil {
		return fmt.Errorf("extract headlines: %w", err)
	}
	if len(extraction.Headlines) == 0 {
		log.Printf("holonews: no HoloPro/Hololive headlines found in first %d posts of thread %d", cfg.SectionSearchPosts, threadID)
		return nil
	}

	processed, err := roundupPostAlreadyProcessed(ctx, rdb, threadID, extraction.PostID)
	if err != nil {
		return fmt.Errorf("redis source post compare: %w", err)
	}
	if processed {
		log.Printf("holonews: roundup post %d in thread %d was already processed", extraction.PostID, threadID)
		return nil
	}

	changed, err := headlinesChanged(ctx, rdb, extraction.Headlines)
	if err != nil {
		return fmt.Errorf("redis compare: %w", err)
	}
	if !changed {
		log.Printf("holonews: no new articles in thread %d", threadID)
		return nil
	}

	log.Printf("holonews: new articles detected in thread %d from post %d", threadID, extraction.PostID)
	for i, headline := range extraction.Headlines {
		log.Printf("holonews: headline %d: %s", i+1, headline)
	}

	roster, err := loadTalentRoster(ctx, pool)
	if err != nil {
		return fmt.Errorf("load talent roster: %w", err)
	}
	matcher := talents.NewMatcher(roster)

	removed, err := loadRemovedThumbnailHeadlines(ctx, pool)
	if err != nil {
		return fmt.Errorf("load removed thumbnails: %w", err)
	}

	existingItems, err := loadExistingHeadlineMap(ctx, rdb)
	if err != nil {
		return fmt.Errorf("load existing holonews state: %w", err)
	}

	ranked, err := rankHeadlines(ctx, geminiClient, cfg, extraction.Headlines)
	if err != nil {
		return fmt.Errorf("rank headlines: %w", err)
	}

	items := make([]storedHeadline, 0, len(extraction.Headlines))
	byHeadline := make(map[string]*storedHeadline, len(extraction.Headlines))
	for _, headline := range extraction.Headlines {
		item := storedHeadline{Headline: headline}
		if existing, ok := existingItems[headline]; ok {
			item.ThumbnailS3Key = existing.ThumbnailS3Key
		}
		items = append(items, item)
		byHeadline[headline] = &items[len(items)-1]
	}

	for _, headline := range extraction.Headlines {
		entry := byHeadline[headline]
		if entry == nil {
			continue
		}
		entry.Characters = identifyHeadlineTalents(ctx, geminiClient, cfg, headline, matcher)
	}

	for _, rankedItem := range ranked {
		entry := byHeadline[rankedItem.Headline]
		if entry == nil {
			continue
		}
		rank := rankedItem.Rank
		entry.Rank = &rank

		if _, ok := removed[canonicalHeadlineKey(rankedItem.Headline)]; ok {
			log.Printf("holonews: no thumbnail rank=%d headline=%q: an admin removed it", rankedItem.Rank, rankedItem.Headline)
			continue
		}

		if skipThumbnailGeneration {
			if entry.ThumbnailS3Key != nil {
				log.Printf("holonews: skip thumbnail generation rank=%d headline=%q reusing s3_key=%s", rankedItem.Rank, rankedItem.Headline, *entry.ThumbnailS3Key)
			} else {
				log.Printf("holonews: skip thumbnail generation rank=%d headline=%q no existing thumbnail to reuse", rankedItem.Rank, rankedItem.Headline)
			}
			continue
		}

		promptData, err := generateThumbnailPrompt(ctx, geminiClient, cfg, rankedItem.Headline, entry.Characters)
		if err != nil {
			log.Printf("holonews: prompt generation failed for rank=%d headline=%q: %v", rankedItem.Rank, rankedItem.Headline, err)
			continue
		}
		plan := planThumbnail(entry.Characters, promptData)
		if !plan.Draw {
			log.Printf("holonews: no thumbnail rank=%d headline=%q: %s", rankedItem.Rank, rankedItem.Headline, plan.Reason)
			continue
		}

		log.Printf("holonews: thumbnail prompt rank=%d headline=%q characters=%v prompt=%s", rankedItem.Rank, rankedItem.Headline, entry.Characters, promptData.ImagePrompt)

		refImages, err := loadReferenceImagesFromCDN(ctx, fetchClient, cfg, entry.Characters)
		if err != nil {
			log.Printf("holonews: reference image loading failed for rank=%d headline=%q: %v", rankedItem.Rank, rankedItem.Headline, err)
		}

		img, mimeType, err := generateThumbnail(ctx, geminiClient, cfg, plan.Prompt, refImages)
		if err != nil {
			log.Printf("holonews: thumbnail generation failed for rank=%d headline=%q: %v", rankedItem.Rank, rankedItem.Headline, err)
			continue
		}

		s3Key, err := uploadThumbnail(ctx, s3Client, cfg, rankedItem.Headline, rankedItem.Rank, img, mimeType)
		if err != nil {
			log.Printf("holonews: thumbnail upload failed for rank=%d headline=%q: %v", rankedItem.Rank, rankedItem.Headline, err)
			continue
		}
		entry.ThumbnailS3Key = &s3Key
	}

	// Drawing takes minutes: an admin may have removed a thumbnail meanwhile.
	removed, err = loadRemovedThumbnailHeadlines(ctx, pool)
	if err != nil {
		return fmt.Errorf("load removed thumbnails: %w", err)
	}
	for i := range items {
		if _, ok := removed[canonicalHeadlineKey(items[i].Headline)]; ok {
			items[i].ThumbnailS3Key = nil
		}
	}

	payload := storedPayload{
		ThreadID:   threadID,
		SourcePost: extraction.PostID,
		UpdatedAt:  time.Now().UTC().Format(time.RFC3339),
		Items:      items,
	}
	if err := upsertStoredPayloadToDB(ctx, pool, cfg, payload); err != nil {
		return fmt.Errorf("database store: %w", err)
	}
	if err := replaceRedisState(ctx, rdb, payload); err != nil {
		return fmt.Errorf("redis store: %w", err)
	}

	log.Printf("holonews: stored %d headlines", len(payload.Items))
	for _, item := range payload.Items {
		if item.ThumbnailS3Key != nil {
			log.Printf("holonews: stored headline=%q rank=%d characters=%v s3_key=%s", item.Headline, derefInt(item.Rank), item.Characters, *item.ThumbnailS3Key)
			continue
		}
		log.Printf("holonews: stored headline=%q rank=%d characters=%v s3_key=", item.Headline, derefInt(item.Rank), item.Characters)
	}

	return nil
}

func findNewsThread(ctx context.Context, client *http.Client, rdb *redis.Client, board string) (int64, error) {
	pages, err := fetchCatalog(ctx, client, board)
	if err != nil {
		return 0, err
	}

	match := pickNewsThread(pages)
	threadID := match.ThreadID
	if threadID != 0 {
		log.Printf("holonews: matched /news/ thread id=%d by=%s subject=%q page=%d", match.ThreadID, match.MatchedBy, match.Subject, match.Page)
	}

	currentStr, _ := rdb.Get(ctx, redisThreadKey).Result()
	currentID, _ := strconv.ParseInt(currentStr, 10, 64)
	if threadID != 0 && threadID != currentID {
		if err := rdb.Set(ctx, redisThreadKey, threadID, 0).Err(); err != nil {
			return 0, err
		}
		return threadID, nil
	}
	if threadID != 0 {
		return threadID, nil
	}
	if currentID != 0 {
		_ = rdb.Del(ctx, redisThreadKey).Err()
	}
	return 0, nil
}

const newsThreadMarker = "/news/"

type newsThreadMatch struct {
	ThreadID  int64
	Page      int
	Subject   string
	MatchedBy string
}

// pickNewsThread finds the /news/ roundup thread in the catalog. Most roundups put "/news/" in the
// subject. Some leave the subject blank and open with "Welcome to /news/, ...", so when no subject
// matches, a thread whose opening post starts with a line naming /news/ counts too. Only that first
// line is checked, so a thread that merely links /news/ further down isn't taken for the roundup.
func pickNewsThread(pages []catalogPage) newsThreadMatch {
	for _, page := range pages {
		for _, thread := range page.Threads {
			subject := strings.ToLower(html.UnescapeString(strings.TrimSpace(thread.Sub)))
			if strings.Contains(subject, newsThreadMarker) {
				return newsThreadMatch{ThreadID: thread.No, Page: page.Page, Subject: thread.Sub, MatchedBy: "subject"}
			}
		}
	}
	for _, page := range pages {
		for _, thread := range page.Threads {
			if strings.Contains(strings.ToLower(firstTextLine(thread.Com)), newsThreadMarker) {
				return newsThreadMatch{ThreadID: thread.No, Page: page.Page, Subject: thread.Sub, MatchedBy: "opening_line"}
			}
		}
	}
	return newsThreadMatch{}
}

// firstTextLine returns the first non-empty line of a post's text.
func firstTextLine(com string) string {
	for _, line := range splitLines(normalizePostText(com)) {
		if line != "" {
			return line
		}
	}
	return ""
}

func fetchCatalog(ctx context.Context, client *http.Client, board string) ([]catalogPage, error) {
	body, err := fetch(ctx, client, fmt.Sprintf("https://a.4cdn.org/%s/catalog.json", board))
	if err != nil {
		return nil, err
	}
	var pages []catalogPage
	if err := json.Unmarshal(body, &pages); err != nil {
		return nil, err
	}
	return pages, nil
}

func fetchThread(ctx context.Context, client *http.Client, board string, threadID int64) ([]post, error) {
	body, err := fetch(ctx, client, fmt.Sprintf("https://a.4cdn.org/%s/thread/%d.json", board, threadID))
	if err != nil {
		return nil, err
	}
	var resp threadResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, err
	}
	return resp.Posts, nil
}

func fetch(ctx context.Context, client *http.Client, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		data, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("http %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	return io.ReadAll(resp.Body)
}

func extractHeadlines(posts []post, maxPosts int) (headlineExtraction, error) {
	if maxPosts > len(posts) {
		maxPosts = len(posts)
	}
	var selected headlineExtraction
	selectedIndex := -1
	selectedQuoted := false
	for i := 0; i < maxPosts; i++ {
		logPostInspection(posts[i], i)
		candidates := extractHeadlineCandidatesFromPost(posts[i])
		for _, candidate := range candidates {
			log.Printf("holonews: extracted %d %s headlines from post %d", len(candidate.Headlines), candidate.SectionKey, posts[i].No)
			if selected.PostID == 0 || candidate.Quoted && !selectedQuoted || candidate.Quoted == selectedQuoted && i >= selectedIndex {
				selected = headlineExtraction{
					PostID:     posts[i].No,
					SectionKey: candidate.SectionKey,
					Headlines:  candidate.Headlines,
				}
				selectedIndex = i
				selectedQuoted = candidate.Quoted
			}
		}
	}
	if selected.PostID != 0 {
		log.Printf("holonews: selected %s roundup from post %d", selected.SectionKey, selected.PostID)
		return selected, nil
	}
	return headlineExtraction{}, fmt.Errorf("no %s/%s section found", defaultSectionHeader, hololiveSectionKey)
}

type headlineCandidate struct {
	SectionKey string
	Headlines  []string
	Quoted     bool
}

func extractHeadlinesFromPost(p post) []string {
	candidates := extractHeadlineCandidatesFromPost(p)
	if len(candidates) == 0 {
		return nil
	}
	return candidates[0].Headlines
}

func extractHeadlineCandidatesFromPost(p post) []headlineCandidate {
	text := normalizePostText(p.Com)
	if text == "" {
		text = normalizePostText(p.Sub)
	}
	if text == "" {
		return nil
	}

	lines := splitLines(text)
	var candidates []headlineCandidate
	for i, line := range lines {
		if sectionKey, ok := sectionHeaderKey(line); ok {
			log.Printf("holonews: post %d candidate section line %d raw=%q", p.No, i+1, line)

			start := i + 1
			for start < len(lines) && strings.TrimSpace(lines[start]) == "" {
				start++
			}
			if start >= len(lines) {
				log.Printf("holonews: post %d found %s but no lines followed it", p.No, sectionKey)
				continue
			}

			mode := "plain"
			quoted := isGreentextBullet(lines[start])
			if quoted {
				mode = "quoted"
			}
			log.Printf("holonews: post %d parsing %s section in %s mode starting at line %d", p.No, sectionKey, mode, start+1)

			var headlines []string
			for _, next := range lines[start:] {
				trimmed := strings.TrimSpace(next)
				if trimmed == "" {
					if len(headlines) > 0 {
						log.Printf("holonews: post %d stopping section parse on blank line after %d headlines", p.No, len(headlines))
						break
					}
					continue
				}

				if quoted {
					if !isGreentextBullet(trimmed) {
						log.Printf("holonews: post %d stopping quoted section parse on non-headline line %q", p.No, trimmed)
						break
					}
				} else if looksLikeSectionHeader(trimmed) {
					log.Printf("holonews: post %d stopping plain section parse on likely section header %q", p.No, trimmed)
					break
				}

				headline := trimmed
				if quoted {
					headline = strings.TrimSpace(strings.TrimPrefix(trimmed, ">"))
				}
				if headline == "" {
					continue
				}
				headlines = append(headlines, headline)
			}
			if len(headlines) > 0 {
				candidates = append(candidates, headlineCandidate{
					SectionKey: sectionKey,
					Headlines:  dedupeStrings(headlines),
					Quoted:     quoted,
				})
			}
		}
	}

	return candidates
}

func sectionHeaderKey(line string) (string, bool) {
	trimmed := strings.TrimSpace(line)
	trimmed = strings.TrimRight(trimmed, ":：")
	switch strings.ToLower(strings.TrimSpace(trimmed)) {
	case defaultSectionHeader:
		return defaultSectionHeader, true
	case hololiveSectionKey:
		return hololiveSectionKey, true
	default:
		return "", false
	}
}

func isGreentextBullet(line string) bool {
	trimmed := strings.TrimSpace(line)
	return strings.HasPrefix(trimmed, ">") && !strings.HasPrefix(trimmed, ">>")
}

func looksLikeSectionHeader(line string) bool {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return false
	}
	if strings.Contains(trimmed, " ANCHOR") {
		return true
	}
	if strings.HasSuffix(trimmed, ":") && len(trimmed) <= 80 {
		return true
	}
	if _, ok := sectionHeaderKey(trimmed); ok {
		return true
	}
	return false
}

func logPostInspection(p post, index int) {
	text := normalizePostText(p.Com)
	source := "com"
	if text == "" {
		text = normalizePostText(p.Sub)
		source = "sub"
	}
	if text == "" {
		log.Printf("holonews: inspect post index=%d id=%d source=empty", index, p.No)
		return
	}

	lines := splitLines(text)
	previewCount := len(lines)
	if previewCount > 12 {
		previewCount = 12
	}
	log.Printf("holonews: inspect post index=%d id=%d source=%s total_lines=%d preview=%q", index, p.No, source, len(lines), strings.Join(lines[:previewCount], " | "))
}

func normalizePostText(raw string) string {
	if raw == "" {
		return ""
	}
	text := html.UnescapeString(raw)
	text = strings.ReplaceAll(text, "<br>", "\n")
	text = strings.ReplaceAll(text, "<br/>", "\n")
	text = strings.ReplaceAll(text, "<br />", "\n")
	text = strings.ReplaceAll(text, "</p>", "\n")
	text = stripTags(text)
	return strings.TrimSpace(text)
}

func stripTags(s string) string {
	var b strings.Builder
	inTag := false
	for _, r := range s {
		switch r {
		case '<':
			inTag = true
		case '>':
			if inTag {
				inTag = false
			} else {
				b.WriteRune(r)
			}
		default:
			if !inTag {
				b.WriteRune(r)
			}
		}
	}
	return b.String()
}

func splitLines(s string) []string {
	rawLines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	out := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		out = append(out, strings.TrimSpace(line))
	}
	return out
}

func dedupeStrings(items []string) []string {
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, item := range items {
		if _, ok := seen[item]; ok {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
	}
	return out
}

func headlinesChanged(ctx context.Context, rdb *redis.Client, headlines []string) (bool, error) {
	current, err := rdb.HGetAll(ctx, redisHeadlineHashKey).Result()
	if err != nil && !errors.Is(err, redis.Nil) {
		return false, err
	}

	next := make(map[string]string, len(headlines))
	for _, headline := range headlines {
		next[headline] = headlineDigest(headline)
	}

	if len(current) != len(next) {
		return true, nil
	}
	for headline, digest := range next {
		if current[headline] != digest {
			return true, nil
		}
	}
	return false, nil
}

func roundupPostAlreadyProcessed(ctx context.Context, rdb *redis.Client, threadID, sourcePostID int64) (bool, error) {
	payload, ok, err := loadStoredPayloadFromRedis(ctx, rdb)
	if err != nil {
		return false, err
	}
	return storedPayloadMatchesSourcePost(payload, ok, threadID, sourcePostID), nil
}

func storedPayloadMatchesSourcePost(payload storedPayload, ok bool, threadID, sourcePostID int64) bool {
	return ok && payload.ThreadID == threadID && payload.SourcePost == sourcePostID
}

func headlineDigest(headline string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(headline)))
	return hex.EncodeToString(sum[:])
}

// loadTalentRoster lists the active channels by English name, with the stock symbol the alias table
// is keyed by.
func loadTalentRoster(ctx context.Context, pool *pgxpool.Pool) ([]talents.Talent, error) {
	rows, err := pool.Query(ctx, `
		SELECT DISTINCT ON (btrim(yc.name_english))
			btrim(yc.name_english),
			COALESCE(ma.symbol, yc.symbol, '')
		FROM yt.youtube_channels yc
		LEFT JOIN market.market_assets ma
			ON ma.youtube_channel_id = yc.youtube_channel_id
		WHERE yc.is_active = true
		  AND yc.name_english IS NOT NULL
		  AND btrim(yc.name_english) <> ''
		ORDER BY btrim(yc.name_english) ASC, ma.id ASC NULLS LAST
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []talents.Talent
	for rows.Next() {
		var talent talents.Talent
		if err := rows.Scan(&talent.Name, &talent.Symbol); err != nil {
			return nil, err
		}
		out = append(out, talent)
	}
	if rows.Err() != nil {
		return nil, rows.Err()
	}
	return out, nil
}

// loadRemovedThumbnailHeadlines gives the headlines (canonicalHeadlineKey) whose thumbnail an admin
// removed. holonews doesn't draw those again; an admin's "new thumbnail" clears the mark.
func loadRemovedThumbnailHeadlines(ctx context.Context, pool *pgxpool.Pool) (map[string]struct{}, error) {
	rows, err := pool.Query(ctx, `
		SELECT headline
		FROM info.member_news
		WHERE thumbnail_removed_at IS NOT NULL
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]struct{}{}
	for rows.Next() {
		var headline string
		if err := rows.Scan(&headline); err != nil {
			return nil, err
		}
		out[canonicalHeadlineKey(headline)] = struct{}{}
	}
	if rows.Err() != nil {
		return nil, rows.Err()
	}
	return out, nil
}

func loadChannelIDsByEnglishName(ctx context.Context, pool *pgxpool.Pool) (map[string][]string, error) {
	rows, err := pool.Query(ctx, `
		SELECT btrim(name_english), youtube_channel_id
		FROM yt.youtube_channels
		WHERE name_english IS NOT NULL
		  AND btrim(name_english) <> ''
		ORDER BY btrim(name_english) ASC, youtube_channel_id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string][]string{}
	for rows.Next() {
		var name string
		var channelID string
		if err := rows.Scan(&name, &channelID); err != nil {
			return nil, err
		}
		key := strings.ToLower(strings.TrimSpace(name))
		if key == "" {
			continue
		}
		existing := out[key]
		alreadyPresent := false
		for _, current := range existing {
			if current == channelID {
				alreadyPresent = true
				break
			}
		}
		if alreadyPresent {
			continue
		}
		out[key] = append(existing, channelID)
	}
	if rows.Err() != nil {
		return nil, rows.Err()
	}
	return out, nil
}

func rankHeadlines(ctx context.Context, client *http.Client, cfg Config, headlines []string) ([]rankedHeadline, error) {
	var b strings.Builder
	b.WriteString("Task: select and rank the most interesting and newsworthy Hololive headlines.\n")
	b.WriteString("Select exactly ")
	b.WriteString(strconv.Itoa(cfg.TopNewsCount))
	b.WriteString(" headlines from the list below.\n")
	b.WriteString("Assign ranks 1 through ")
	b.WriteString(strconv.Itoa(cfg.TopNewsCount))
	b.WriteString(", where 1 is the most newsworthy.\n")
	b.WriteString("Hard rules:\n")
	b.WriteString("- Use only headlines exactly as written in the provided list.\n")
	b.WriteString("- Do not rewrite, summarize, explain, or comment.\n")
	b.WriteString("- Choose the most interesting and newsworthy headlines, that are relevant to specific people and not vague.\n")
	b.WriteString("- The headlines will be used to generate thumbnails, so pick ones that would have an obvious or interesting visual.\n")
	b.WriteString("- Output JSON only.\n")
	b.WriteString("- Output one single line.\n")
	b.WriteString("- Output exactly this schema and no extra fields:\n")
	b.WriteString("{\"ranked\":[{\"rank\":1,\"headline\":\"exact headline from list\"},{\"rank\":2,\"headline\":\"exact headline from list\"},{\"rank\":3,\"headline\":\"exact headline from list\"}]}\n")
	b.WriteString("Available headlines:\n")
	for i, headline := range headlines {
		b.WriteString(strconv.Itoa(i + 1))
		b.WriteString(". ")
		b.WriteString(headline)
		b.WriteString("\n")
	}
	basePrompt := b.String()

	var parsed struct {
		Ranked []rankedHeadline `json:"ranked"`
	}
	var lastErr error
	for attempt := 1; attempt <= 3; attempt++ {
		prompt := basePrompt
		if attempt > 1 {
			prompt += "\nIMPORTANT RETRY INSTRUCTION: Your previous response was invalid. Return one single line of valid JSON only. No markdown. No prose. No code fences. No explanation. Use exactly this shape: {\"ranked\":[{\"rank\":1,\"headline\":\"exact headline from list\"},{\"rank\":2,\"headline\":\"exact headline from list\"},{\"rank\":3,\"headline\":\"exact headline from list\"}]}"
		}

		text, err := callGeminiText(ctx, client, cfg.GeminiAPIKey, cfg.GeminiTextModel, prompt)
		if err != nil {
			lastErr = err
			log.Printf("holonews: rank headlines attempt=%d failed: %v", attempt, err)
			continue
		}

		if err := json.Unmarshal([]byte(extractJSON(text)), &parsed); err != nil {
			lastErr = fmt.Errorf("parse ranking JSON: %w", err)
			log.Printf("holonews: rank headlines attempt=%d returned invalid JSON: %v raw=%q", attempt, err, text)
			continue
		}

		lastErr = nil
		break
	}
	if lastErr != nil {
		return nil, lastErr
	}

	valid := make(map[string]struct{}, len(headlines))
	for _, headline := range headlines {
		valid[headline] = struct{}{}
	}

	seenRank := make(map[int]struct{}, len(parsed.Ranked))
	seenHeadline := make(map[string]struct{}, len(parsed.Ranked))
	out := make([]rankedHeadline, 0, cfg.TopNewsCount)
	for _, item := range parsed.Ranked {
		if item.Rank < 1 || item.Rank > cfg.TopNewsCount {
			continue
		}
		if _, ok := valid[item.Headline]; !ok {
			continue
		}
		if _, ok := seenRank[item.Rank]; ok {
			continue
		}
		if _, ok := seenHeadline[item.Headline]; ok {
			continue
		}
		seenRank[item.Rank] = struct{}{}
		seenHeadline[item.Headline] = struct{}{}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Rank < out[j].Rank })
	if len(out) == 0 {
		return nil, fmt.Errorf("model returned no usable ranked headlines")
	}
	return out, nil
}

// thumbnailStyleRules is the illustrator brief every thumbnail prompt starts from. Keep in step with
// api/src/services/holonewsThumbnails.js.
const thumbnailStyleRules = "Act as an expert VTuber Thumbnail Illustrator. I will give you a video headline. You must translate the core concept into a fun, visually clear prompt for an image generator.\n" +
	"DEFAULT TONE: cute, playful, lively, charming, humorous, and expressive. The image should usually feel fun or endearing, not threatening, sinister, manic, or evil.\n" +
	"Only use extreme chaos, panic, or manic comedy when the headline clearly calls for it and it would be funny.\n" +
	"CRITICAL RULES YOU MUST FOLLOW:\n" +
	"1. NO TEXT OR LABELS: You are strictly forbidden from asking for words, letters, logos, or signs. Represent concepts with physical props only.\n" +
	"2. STRICT ART STYLE FORMULA: Your 'image_prompt' MUST ALWAYS begin with this exact phrase: '2D flat anime illustration, cel-shaded, official studio key visual, clean crisp lineart, vibrant colors, aesthetic anime screencap, '\n" +
	"3. BANNED WORDS: Never use the words: 3D, realistic, hyper-detailed, cinematic, text, negative space, empty space. We are NOT adding text to these images.\n" +
	"4. CAMERA & POSING: Prefer lively, appealing compositions such as close-up, medium close-up, slight Dutch angle, energetic pose, cheerful lean toward camera, or playful foreshortening. Avoid describing the character as aggressive, menacing, threatening, or attacking unless the headline specifically implies that tone.\n" +
	"5. EXPRESSIONS: Favor bright, cute, funny, confident, surprised, determined, embarrassed, pouty, excited, or mischievous expressions. Use extreme or deranged expressions only if the joke or headline clearly supports it.\n" +
	"6. ACTION WITH PROPS: Don't just place props in the background. Make the characters actively interact with them in a playful or visually clear way, such as hugging, presenting, pointing at, reacting to, or struggling comedically with the object.\n" +
	"7. SAFE ANATOMY ANCHORING: To prevent AI anatomy errors, strictly favor 'upper body shot' or 'cowboy shot' (hips up) to avoid rendering complex leg poses. When interacting with props, prefer phrases like 'holding [prop] with both hands' or 'one hand on [prop], one hand pointing' to anchor the limbs and prevent extra arms.\n"

// thumbnailCastRules says who may appear: exactly the talents the headline names, or nobody.
func thumbnailCastRules(characters []string) string {
	if len(characters) == 0 {
		return "CAST: The headline names no hololive talent, so draw NO people and NO characters at all: no faces, figures, silhouettes, mascots or crowds, and never guess who it might be about, even when it says how many talents are involved. " +
			"If the story has a clear subject you can show with objects or a place (a stage, a game board with dice, a trophy, a calendar, a concert hall), describe that scene with nobody in it. " +
			"If it has nothing clear to picture, return {\"image_prompt\":\"\",\"skip\":true}.\n"
	}
	return "CAST: Draw exactly these hololive talents and nobody else: " + strings.Join(characters, ", ") + ". " +
		"Even if the headline mentions more people or a number of talents, add no other characters, background people or crowds.\n"
}

func generateThumbnailPrompt(ctx context.Context, client *http.Client, cfg Config, headline string, characters []string) (promptResult, error) {
	var b strings.Builder
	b.WriteString("Return JSON only in this shape: {\"image_prompt\":\"...\",\"skip\":false}\n\n")
	b.WriteString(thumbnailStyleRules)
	b.WriteString(thumbnailCastRules(characters))
	b.WriteString("Here is the headline: ")
	b.WriteString(headline)
	b.WriteString("\n")

	text, err := callGeminiText(ctx, client, cfg.GeminiAPIKey, cfg.GeminiTextModel, b.String())
	if err != nil {
		return promptResult{}, err
	}

	var parsed promptResult
	if err := json.Unmarshal([]byte(extractJSON(text)), &parsed); err != nil {
		return promptResult{}, fmt.Errorf("parse prompt JSON: %w", err)
	}
	parsed.ImagePrompt = strings.TrimSpace(parsed.ImagePrompt)
	return parsed, nil
}

type thumbnailPlan struct {
	Draw bool
	// Prompt is the whole prompt for the image model.
	Prompt string
	// Reason says why not, when Draw is false.
	Reason string
}

// planThumbnail decides whether a headline gets a thumbnail. One that names no talent and has
// nothing clear to picture gets none: the site shows its usual picture for a story without one.
func planThumbnail(characters []string, prompt promptResult) thumbnailPlan {
	if len(characters) == 0 && prompt.Skip {
		return thumbnailPlan{Reason: "it names no talent and has nothing clear to picture"}
	}
	if strings.TrimSpace(prompt.ImagePrompt) == "" {
		return thumbnailPlan{Reason: "the prompt came back empty"}
	}
	return thumbnailPlan{Draw: true, Prompt: thumbnailImagePrompt(prompt.ImagePrompt, characters)}
}

// thumbnailImagePrompt is the illustrator's prompt plus who the image model may draw: exactly the
// named talents from their reference images, or nobody.
func thumbnailImagePrompt(imagePrompt string, characters []string) string {
	prompt := strings.TrimSpace(imagePrompt)
	if len(characters) == 0 {
		return prompt + "\nDraw no people and no characters: no faces, figures, silhouettes, mascots or crowds. Show only objects and places."
	}
	subjects := make([]string, 0, len(characters))
	for _, name := range characters {
		if note := referenceImagesFor(name).Note; note != "" {
			subjects = append(subjects, name+" ("+note+")")
		} else {
			subjects = append(subjects, name)
		}
	}
	count := "1 character"
	if len(characters) > 1 {
		count = strconv.Itoa(len(characters)) + " characters"
	}
	return prompt + "\nDraw exactly " + count + ": " + strings.Join(subjects, ", ") + ". Use the attached reference images only for their character designs. Add no other characters, background people or crowds."
}

// identifyHeadlineTalents is who a headline is about: the talents it names (full name, first name or
// a known nickname, found by the name matcher) that the model agrees it's about. The model only ever
// chooses among those, so a headline that names nobody ("... for 4 Hololive talents") gets nobody.
// When the model can't be asked, the names the matcher found stand.
func identifyHeadlineTalents(ctx context.Context, client *http.Client, cfg Config, headline string, matcher *talents.Matcher) []string {
	candidates := matcher.Match(headline)
	if len(candidates) == 0 {
		return nil
	}
	confirmed, err := confirmHeadlineTalents(ctx, client, cfg, headline, candidates)
	if err != nil {
		log.Printf("holonews: talent check failed for headline=%q, keeping the names it matched %v: %v", headline, candidates, err)
		return candidates
	}
	return selectTalents(candidates, confirmed)
}

// selectTalents keeps the candidates the model confirmed, in the headline's order. A name the model
// adds that isn't a candidate is dropped.
func selectTalents(candidates, confirmed []string) []string {
	keep := make(map[string]struct{}, len(confirmed))
	for _, name := range confirmed {
		keep[strings.ToLower(strings.TrimSpace(name))] = struct{}{}
	}
	var out []string
	for _, name := range candidates {
		if _, ok := keep[strings.ToLower(name)]; ok {
			out = append(out, name)
		}
	}
	return out
}

func confirmHeadlineTalents(ctx context.Context, client *http.Client, cfg Config, headline string, candidates []string) ([]string, error) {
	var b strings.Builder
	b.WriteString("Return JSON only in this shape: {\"characters\":[\"Exact Name\"]}\n")
	b.WriteString("A hololive news headline contains these talents' names or nicknames:\n")
	for _, name := range candidates {
		b.WriteString("- ")
		b.WriteString(name)
		b.WriteString("\n")
	}
	b.WriteString("Rules:\n")
	b.WriteString("- Keep a name only if the headline is about that talent or the talent takes part in what it describes.\n")
	b.WriteString("- Drop it if the word means something else there (an everyday word, another person, a game or a brand).\n")
	b.WriteString("- Use only exact names from the list above. Never add anyone else.\n")
	b.WriteString("- Output JSON only, no markdown or commentary.\n")
	b.WriteString("Headline: ")
	b.WriteString(headline)
	b.WriteString("\n")

	text, err := callGeminiText(ctx, client, cfg.GeminiAPIKey, cfg.GeminiTextModel, b.String())
	if err != nil {
		return nil, err
	}

	var parsed struct {
		Characters []string `json:"characters"`
	}
	if err := json.Unmarshal([]byte(extractJSON(text)), &parsed); err != nil {
		return nil, fmt.Errorf("parse character JSON: %w", err)
	}
	return parsed.Characters, nil
}

type referenceImage struct {
	Name     string
	MIMEType string
	Data     []byte
}

// Reference images are named by the hololive site's talent slugs (reference_image_scraper), which
// drop punctuation (La+ -> la-darknesss, Ina'nis -> ninomae-inanis) and don't always match our channel
// names. A duo channel gets one image per member. Keep in step with api/src/services/holonewsThumbnails.js.
type referenceImageSet struct {
	Slugs []string
	Note  string
}

var referenceImageOverrides = map[string]referenceImageSet{
	"fuwamoco-abyssgard": {Slugs: []string{"fuwawa-abyssgard", "mococo-abyssgard"}, Note: "the twins Fuwawa and Mococo Abyssgard, one image each"},
	"robocosan":          {Slugs: []string{"roboco-san"}},
}

// referenceImageSlug keeps lowercase letters, digits and dashes, and joins the words with dashes.
func referenceImageSlug(name string) string {
	kept := strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-':
			return r
		case r == ' ' || r == '\t' || r == '\n' || r == '\r':
			return ' '
		default:
			return -1
		}
	}, strings.ToLower(name))
	return strings.Join(strings.Fields(kept), "-")
}

// referenceImagesFor gives a member's reference image slugs, and a note for the image prompt when it needs one.
func referenceImagesFor(name string) referenceImageSet {
	slug := referenceImageSlug(name)
	if set, ok := referenceImageOverrides[slug]; ok {
		return set
	}
	return referenceImageSet{Slugs: []string{slug}}
}

func loadReferenceImagesFromCDN(ctx context.Context, client *http.Client, cfg Config, names []string) ([]referenceImage, error) {
	if len(names) == 0 {
		return nil, nil
	}
	var out []referenceImage
	var errs []string
	for _, name := range names {
		for _, slug := range referenceImagesFor(name).Slugs {
			imageURL := fmt.Sprintf("%s/%s.jpg", cfg.ReferenceImagesBaseURL, slug)
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, imageURL, nil)
			if err != nil {
				errs = append(errs, fmt.Sprintf("%s (%v)", imageURL, err))
				continue
			}
			resp, err := client.Do(req)
			if err != nil {
				errs = append(errs, fmt.Sprintf("%s (%v)", imageURL, err))
				continue
			}
			data, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				errs = append(errs, fmt.Sprintf("%s (http %d)", imageURL, resp.StatusCode))
				continue
			}
			if readErr != nil {
				errs = append(errs, fmt.Sprintf("%s (%v)", imageURL, readErr))
				continue
			}
			out = append(out, referenceImage{
				Name:     name,
				MIMEType: "image/jpeg",
				Data:     data,
			})
		}
	}
	if len(errs) > 0 {
		return out, fmt.Errorf("missing reference images: %s", strings.Join(errs, "; "))
	}
	return out, nil
}

// generateThumbnail draws one image from a prompt built by planThumbnail and the talents' reference images.
func generateThumbnail(ctx context.Context, client *http.Client, cfg Config, prompt string, refs []referenceImage) ([]byte, string, error) {
	parts := make([]map[string]any, 0, len(refs)+1)
	parts = append(parts, map[string]any{"text": prompt})
	for _, ref := range refs {
		parts = append(parts, map[string]any{
			"inline_data": map[string]any{
				"mime_type": ref.MIMEType,
				"data":      base64.StdEncoding.EncodeToString(ref.Data),
			},
		})
	}

	payload := map[string]any{
		"contents": []map[string]any{
			{
				"role":  "user",
				"parts": parts,
			},
		},
		"generationConfig": map[string]any{
			"temperature":        0.9,
			"responseModalities": []string{"IMAGE"},
			"imageConfig": map[string]any{
				"aspectRatio": "16:9",
				"imageSize":   "2K",
			},
		},
	}

	resp, err := callGemini(ctx, client, cfg.GeminiAPIKey, cfg.GeminiImageModel, payload)
	if err != nil {
		return nil, "", err
	}
	var textParts []string
	for _, candidate := range resp.Candidates {
		for _, part := range candidate.Content.Parts {
			if part.InlineData == nil || part.InlineData.Data == "" {
				if strings.TrimSpace(part.Text) != "" {
					textParts = append(textParts, strings.TrimSpace(part.Text))
				}
				continue
			}
			data, err := base64.StdEncoding.DecodeString(part.InlineData.Data)
			if err != nil {
				return nil, "", err
			}
			return data, part.InlineData.MIMEType, nil
		}
	}
	if len(textParts) > 0 {
		log.Printf("holonews: gemini image response contained text only: %s", strings.Join(textParts, " | "))
	}
	return nil, "", fmt.Errorf("gemini image response missing inline image data")
}

func uploadThumbnail(ctx context.Context, client *s3.Client, cfg Config, headline string, rank int, data []byte, mimeType string) (string, error) {
	ext := mimeExtension(mimeType)
	timestampKey := time.Now().UTC().Format("2006-01-02-150405")
	dataHash := sha256.Sum256(data)
	shortHash := hex.EncodeToString(dataHash[:])[:12]
	key := fmt.Sprintf("%s/%s-%d-%s%s", cfg.ThumbnailS3Prefix, timestampKey, rank, shortHash, ext)

	metadata := map[string]string{
		"headline": headline,
	}
	if err := putImageObject(ctx, client, cfg.AWSBucket, key, data, mimeType, metadata); err != nil {
		return "", err
	}

	thumbnailData, thumbnailMIMEType, err := thumbs.SquareJPEG(data, thumbs.DefaultSize)
	if err != nil {
		return "", fmt.Errorf("build thumbnail resize: %w", err)
	}

	thumbnailKey := thumbs.VariantKey(key)
	thumbnailMetadata := copyMetadata(metadata)
	thumbnailMetadata["source-key"] = key
	thumbnailMetadata["variant"] = "thumbnail"
	if err := putImageObject(ctx, client, cfg.AWSBucket, thumbnailKey, thumbnailData, thumbnailMIMEType, thumbnailMetadata); err != nil {
		return "", fmt.Errorf("upload thumbnail resize: %w", err)
	}
	return key, nil
}

func putImageObject(ctx context.Context, client *s3.Client, bucket, key string, data []byte, mimeType string, metadata map[string]string) error {
	_, err := client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(bucket),
		Key:         aws.String(key),
		Body:        bytes.NewReader(data),
		ContentType: aws.String(mimeType),
		Metadata:    metadata,
	})
	return err
}

func copyMetadata(in map[string]string) map[string]string {
	if len(in) == 0 {
		return map[string]string{}
	}
	out := make(map[string]string, len(in))
	for key, value := range in {
		out[key] = value
	}
	return out
}

func mimeExtension(mimeType string) string {
	if exts, _ := mime.ExtensionsByType(mimeType); len(exts) > 0 {
		return exts[0]
	}
	switch strings.ToLower(mimeType) {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	default:
		return ".bin"
	}
}

func replaceRedisState(ctx context.Context, rdb *redis.Client, payload storedPayload) error {
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	pipe := rdb.TxPipeline()
	pipe.Del(ctx, redisItemsKey, redisHeadlineHashKey)
	for _, item := range payload.Items {
		itemJSON, err := json.Marshal(item)
		if err != nil {
			return err
		}
		pipe.RPush(ctx, redisItemsKey, itemJSON)
		pipe.HSet(ctx, redisHeadlineHashKey, item.Headline, headlineDigest(item.Headline))
	}
	pipe.Set(ctx, redisMetaKey, payloadJSON, 0)
	pipe.Set(ctx, redisThreadKey, payload.ThreadID, 0)
	_, err = pipe.Exec(ctx)
	return err
}

func loadStoredPayloadFromRedis(ctx context.Context, rdb *redis.Client) (storedPayload, bool, error) {
	rawMeta, err := rdb.Get(ctx, redisMetaKey).Result()
	if err != nil && !errors.Is(err, redis.Nil) {
		return storedPayload{}, false, err
	}

	var payload storedPayload
	if strings.TrimSpace(rawMeta) != "" {
		if err := json.Unmarshal([]byte(rawMeta), &payload); err == nil {
			return payload, len(payload.Items) > 0, nil
		}
	}

	rawItems, err := rdb.LRange(ctx, redisItemsKey, 0, -1).Result()
	if err != nil && !errors.Is(err, redis.Nil) {
		return storedPayload{}, false, err
	}

	payload.Items = make([]storedHeadline, 0, len(rawItems))
	for _, raw := range rawItems {
		var item storedHeadline
		if err := json.Unmarshal([]byte(raw), &item); err != nil {
			continue
		}
		payload.Items = append(payload.Items, item)
	}
	return payload, len(payload.Items) > 0, nil
}

func loadExistingHeadlineMap(ctx context.Context, rdb *redis.Client) (map[string]storedHeadline, error) {
	payload, _, err := loadStoredPayloadFromRedis(ctx, rdb)
	if err != nil {
		return nil, err
	}

	out := make(map[string]storedHeadline, len(payload.Items))
	for _, item := range payload.Items {
		out[item.Headline] = item
	}
	return out, nil
}

func backfillRedisNewsToDB(ctx context.Context, pool *pgxpool.Pool, rdb *redis.Client, cfg Config) error {
	payload, ok, err := loadStoredPayloadFromRedis(ctx, rdb)
	if err != nil {
		return fmt.Errorf("load redis payload: %w", err)
	}
	if !ok {
		return nil
	}
	if err := upsertStoredPayloadToDB(ctx, pool, cfg, payload); err != nil {
		return fmt.Errorf("upsert redis payload to db: %w", err)
	}
	log.Printf("holonews: backfilled %d redis headlines into database state", len(payload.Items))
	return nil
}

func upsertStoredPayloadToDB(ctx context.Context, pool *pgxpool.Pool, cfg Config, payload storedPayload) error {
	if len(payload.Items) == 0 {
		return nil
	}

	newsDate := payloadDate(payload)
	channelIDsByName, err := loadChannelIDsByEnglishName(ctx, pool)
	if err != nil {
		return fmt.Errorf("load channel ids by english name: %w", err)
	}

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	seenHeadlines := make(map[string]struct{}, len(payload.Items))
	for _, item := range payload.Items {
		headline := strings.TrimSpace(item.Headline)
		if headline == "" {
			continue
		}
		headlineKey := canonicalHeadlineKey(headline)
		if headlineKey == "" {
			continue
		}
		if _, ok := seenHeadlines[headlineKey]; ok {
			log.Printf("holonews: skip duplicate headline in payload: %q", headline)
			continue
		}
		seenHeadlines[headlineKey] = struct{}{}

		var newsID int64
		existingID, err := findExistingMemberNewsIDByHeadline(ctx, tx, headline)
		if err != nil {
			return fmt.Errorf("lookup member_news headline=%q: %w", headline, err)
		}
		if existingID != 0 {
			// A thumbnail an admin removed stays removed.
			if err := tx.QueryRow(ctx, `
				UPDATE info.member_news
				SET thumbnail_url = CASE WHEN thumbnail_removed_at IS NULL THEN COALESCE($2, thumbnail_url) END
				WHERE id = $1
				RETURNING id
			`, existingID, thumbnailURL(cfg, item.ThumbnailS3Key)).Scan(&newsID); err != nil {
				return fmt.Errorf("update member_news headline=%q id=%d: %w", headline, existingID, err)
			}
		} else if err := tx.QueryRow(ctx, `
				INSERT INTO info.member_news (headline, thumbnail_url, date)
				VALUES ($1, $2, $3)
				ON CONFLICT (headline, date)
				DO UPDATE SET
					thumbnail_url = CASE
						WHEN info.member_news.thumbnail_removed_at IS NULL
						THEN COALESCE(EXCLUDED.thumbnail_url, info.member_news.thumbnail_url)
					END
				RETURNING id
			`, headline, thumbnailURL(cfg, item.ThumbnailS3Key), newsDate).Scan(&newsID); err != nil {
			return fmt.Errorf("upsert member_news headline=%q: %w", headline, err)
		}

		for _, channelID := range channelIDsForItem(item, channelIDsByName) {
			if _, err := tx.Exec(ctx, `
				INSERT INTO info.member_news_channels (news_id, youtube_channel_id)
				VALUES ($1, $2)
				ON CONFLICT DO NOTHING
			`, newsID, channelID); err != nil {
				return fmt.Errorf("upsert member_news_channels headline=%q channel=%s: %w", headline, channelID, err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit member_news tx: %w", err)
	}
	return nil
}

func findExistingMemberNewsIDByHeadline(ctx context.Context, tx pgx.Tx, headline string) (int64, error) {
	var id int64
	err := tx.QueryRow(ctx, `
		SELECT id
		FROM info.member_news
		WHERE lower(regexp_replace(btrim(headline), '[[:space:]]+', ' ', 'g')) =
		      lower(regexp_replace(btrim($1), '[[:space:]]+', ' ', 'g'))
		ORDER BY date ASC, id ASC
		LIMIT 1
	`, headline).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return id, nil
}

func canonicalHeadlineKey(headline string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(headline)), " "))
}

func payloadDate(payload storedPayload) time.Time {
	updatedAt := strings.TrimSpace(payload.UpdatedAt)
	if updatedAt != "" {
		if parsed, err := time.Parse(time.RFC3339, updatedAt); err == nil {
			utc := parsed.UTC()
			return time.Date(utc.Year(), utc.Month(), utc.Day(), 0, 0, 0, 0, time.UTC)
		}
	}
	now := time.Now().UTC()
	return time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
}

func thumbnailURL(cfg Config, s3Key *string) *string {
	if s3Key == nil {
		return nil
	}
	key := strings.TrimSpace(*s3Key)
	if key == "" {
		return nil
	}
	segments := strings.Split(key, "/")
	for i, segment := range segments {
		segments[i] = url.PathEscape(segment)
	}
	url := fmt.Sprintf("%s/%s", cfg.ThumbnailCDNBaseURL, strings.Join(segments, "/"))
	return &url
}

func channelIDsForItem(item storedHeadline, channelIDsByName map[string][]string) []string {
	var out []string
	seen := map[string]struct{}{}
	for _, character := range item.Characters {
		key := strings.ToLower(strings.TrimSpace(character))
		if key == "" {
			continue
		}
		for _, channelID := range channelIDsByName[key] {
			if _, ok := seen[channelID]; ok {
				continue
			}
			seen[channelID] = struct{}{}
			out = append(out, channelID)
		}
	}
	return out
}

func callGeminiText(ctx context.Context, client *http.Client, apiKey, model, prompt string) (string, error) {
	payload := map[string]any{
		"contents": []map[string]any{
			{
				"role": "user",
				"parts": []map[string]any{
					{"text": prompt},
				},
			},
		},
		"generationConfig": map[string]any{
			"temperature":      0.3,
			"maxOutputTokens":  4096,
			"responseMimeType": "application/json",
		},
	}
	resp, err := callGemini(ctx, client, apiKey, model, payload)
	if err != nil {
		return "", err
	}
	for _, candidate := range resp.Candidates {
		for _, part := range candidate.Content.Parts {
			if strings.TrimSpace(part.Text) != "" {
				return strings.TrimSpace(part.Text), nil
			}
		}
	}
	return "", fmt.Errorf("gemini text response missing content")
}

func callGemini(ctx context.Context, client *http.Client, apiKey, model string, payload map[string]any) (geminiResponse, error) {
	var out geminiResponse

	body, err := json.Marshal(payload)
	if err != nil {
		return out, err
	}

	endpoint := fmt.Sprintf("https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent", url.PathEscape(model))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return out, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-goog-api-key", apiKey)

	resp, err := client.Do(req)
	if err != nil {
		if isTimeoutErr(err) {
			return out, fmt.Errorf("gemini request timeout")
		}
		return out, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		data, _ := io.ReadAll(resp.Body)
		return out, fmt.Errorf("gemini http %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return out, err
	}
	if len(out.Candidates) == 0 {
		return out, fmt.Errorf("gemini response missing candidates")
	}
	return out, nil
}

func extractJSON(s string) string {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}") {
		return trimmed
	}
	start := strings.Index(trimmed, "{")
	end := strings.LastIndex(trimmed, "}")
	if start >= 0 && end > start {
		return trimmed[start : end+1]
	}
	return trimmed
}

func isTimeoutErr(err error) bool {
	if err == nil {
		return false
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	return errors.Is(err, context.DeadlineExceeded) || strings.Contains(strings.ToLower(err.Error()), "timeout")
}

func derefInt(v *int) int {
	if v == nil {
		return 0
	}
	return *v
}

func resetRedisState(ctx context.Context, rdb *redis.Client) error {
	return rdb.Del(ctx, redisItemsKey, redisHeadlineHashKey, redisMetaKey, redisThreadKey).Err()
}
